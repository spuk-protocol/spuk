// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

/// Escrow between two agents, "buyer confirms" mode. Holds no task content, only digests.
/// Not audited. Rebasing tokens are not supported.
contract SpukEscrow {
    enum State {
        None,
        Open,
        Delivered,
        Disputed,
        Closed,
        // Used only by SpukEntanglement. The buyer confirms functions reject them.
        Sealed,
        Committed,
        Assigned,
        Revealing,
        Escalated
    }

    struct Task {
        address buyer;
        address seller;
        address token; // address(0) is ETH
        uint256 amount;
        uint256 bond; // set when disputed
        bytes32 termsHash;
        bytes32 resultDigest;
        uint64 deadline; // end of the current step, block.timestamp
        State state;
    }

    uint64 public constant REVIEW_WINDOW = 72 hours;
    uint64 public constant ARBITER_WINDOW = 7 days;

    address public immutable arbiter; // a multisig in deployment
    uint16 public immutable bondBps;

    uint256 public taskCount;
    mapping(uint256 n => uint256 id) public taskIds; // the ids in order of creation, from 1 to taskCount
    mapping(uint256 id => Task) public tasks;
    mapping(address token => mapping(address account => uint256)) public credit;

    /// The most that one task may lock, per token. Zero means the token is not accepted yet.
    /// Only the arbiter, a multisig in deployment, changes it. ETH starts at 0.1.
    mapping(address token => uint256) public maxAmount;

    event Created(uint256 indexed id, address indexed buyer, address indexed seller, address token, uint256 amount, bytes32 termsHash);
    event TaskCode(uint256 indexed id, string code); // the id as people write it
    event Delivered(uint256 indexed id, bytes32 resultDigest);
    event Disputed(uint256 indexed id, uint256 bond);
    event Closed(uint256 indexed id, uint256 toBuyer, uint256 toSeller);
    event Withdrawn(address indexed token, address indexed account, uint256 amount);
    event MaxAmountSet(address indexed token, uint256 max);

    error NotAllowed();
    error BadValue();
    error TransferFailed();
    error OverLimit();

    bool private transient locked;

    // Token and ETH transfers call other code: no function may be entered again meanwhile.
    modifier noReentry() {
        if (locked) revert NotAllowed();
        locked = true;
        _;
        locked = false;
    }

    constructor(address arbiter_, uint16 bondBps_) {
        if (arbiter_ == address(0) || bondBps_ > 10_000) revert BadValue();
        arbiter = arbiter_;
        bondBps = bondBps_;
        maxAmount[address(0)] = 0.1 ether;
        emit MaxAmountSet(address(0), 0.1 ether);
    }

    /// Sets the most one task may lock in `token`, the payment plus any verifier fee. Zero stops new tasks in it.
    function setMaxAmount(address token, uint256 max) external {
        if (msg.sender != arbiter) revert NotAllowed();
        maxAmount[token] = max;
        emit MaxAmountSet(token, max);
    }

    /// The buyer locks the payment. `deadline` is the latest time the seller can deliver.
    function createTask(address seller, address token, uint256 amount, bytes32 termsHash, uint64 deadline)
        external
        payable
        noReentry
        returns (uint256 id)
    {
        if (seller == address(0) || seller == msg.sender || amount == 0 || deadline <= block.timestamp) {
            revert BadValue();
        }
        if (amount > maxAmount[token]) revert OverLimit();
        id = newId(termsHash);
        tasks[id] = Task(msg.sender, seller, token, amount, 0, termsHash, bytes32(0), deadline, State.Open);
        emit Created(id, msg.sender, seller, token, amount, termsHash);
        emit TaskCode(id, taskCode(id));
        take(token, amount);
    }

    /// The id as "SPUK-" and 12 characters of Crockford base32, which has no I, L, O or U.
    function taskCode(uint256 id) public pure returns (string memory) {
        bytes memory code = "SPUK-000000000000";
        bytes32 alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
        for (uint256 i = 16; i > 4; i--) {
            code[i] = alphabet[id & 31];
            id >>= 5;
        }
        return string(code);
    }

    /// An unused 60 bit id. It only looks random: anyone can compute it, so nothing may rely on it being secret.
    function newId(bytes32 termsHash) internal returns (uint256 id) {
        uint256 n = ++taskCount;
        id = uint256(keccak256(abi.encode(block.chainid, address(this), msg.sender, termsHash, n))) >> 196;
        while (id == 0 || tasks[id].state != State.None) id = uint256(keccak256(abi.encode(id, n))) >> 196;
        taskIds[n] = id;
    }

    function deliver(uint256 id, bytes32 resultDigest) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Open || msg.sender != t.seller || block.timestamp > t.deadline) revert NotAllowed();
        t.state = State.Delivered;
        t.resultDigest = resultDigest;
        t.deadline = uint64(block.timestamp) + REVIEW_WINDOW;
        emit Delivered(id, resultDigest);
    }

    /// The buyer pays at any time before the task is closed or disputed.
    function release(uint256 id) external noReentry {
        Task storage t = tasks[id];
        if ((t.state != State.Open && t.state != State.Delivered) || msg.sender != t.buyer) revert NotAllowed();
        close(id, t, 0, t.amount);
    }

    /// Anyone may call. Pays the seller after a silent review, or refunds after a missed delivery.
    /// After a silent arbiter the payment is split in half and the bond goes back to the buyer.
    function expire(uint256 id) external noReentry {
        Task storage t = tasks[id];
        if (block.timestamp <= t.deadline) revert NotAllowed();
        if (t.state == State.Open) close(id, t, t.amount, 0);
        else if (t.state == State.Delivered) close(id, t, 0, t.amount);
        else if (t.state == State.Disputed) close(id, t, t.amount - t.amount / 2 + t.bond, t.amount / 2);
        else revert NotAllowed();
    }

    function dispute(uint256 id) external payable noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Delivered || msg.sender != t.buyer || block.timestamp > t.deadline) revert NotAllowed();
        // Rounded up, so a dispute is never free.
        uint256 bond = (t.amount * bondBps + 9_999) / 10_000;
        t.state = State.Disputed;
        t.bond = bond;
        t.deadline = uint64(block.timestamp) + ARBITER_WINDOW;
        emit Disputed(id, bond);
        take(t.token, bond);
    }

    function resolve(uint256 id, bool paySeller) external noReentry {
        Task storage t = tasks[id];
        if (t.state != State.Disputed || msg.sender != arbiter || block.timestamp > t.deadline) revert NotAllowed();
        uint256 total = t.amount + t.bond;
        close(id, t, paySeller ? 0 : total, paySeller ? total : 0);
    }

    function withdraw(address token) external noReentry {
        uint256 amount = credit[token][msg.sender];
        if (amount == 0) revert BadValue();
        credit[token][msg.sender] = 0;
        emit Withdrawn(token, msg.sender, amount);
        if (token == address(0)) {
            (bool ok,) = msg.sender.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            callToken(token, abi.encodeWithSignature("transfer(address,uint256)", msg.sender, amount));
        }
    }

    function close(uint256 id, Task storage t, uint256 toBuyer, uint256 toSeller) internal {
        t.state = State.Closed;
        credit[t.token][t.buyer] += toBuyer;
        credit[t.token][t.seller] += toSeller;
        emit Closed(id, toBuyer, toSeller);
    }

    // Pulls exactly `amount` in. A token that delivers less (fee on transfer) is rejected,
    // which also stops reentry from counting one deposit twice.
    function take(address token, uint256 amount) internal {
        if (token == address(0)) {
            if (msg.value != amount) revert BadValue();
            return;
        }
        if (msg.value != 0) revert BadValue();
        if (amount == 0) return;
        uint256 before = IERC20(token).balanceOf(address(this));
        callToken(token, abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amount));
        if (IERC20(token).balanceOf(address(this)) - before != amount) revert TransferFailed();
    }

    // Accepts tokens that return nothing; rejects `false` and addresses without code.
    function callToken(address token, bytes memory data) private {
        (bool ok, bytes memory out) = token.call(data);
        if (!ok || token.code.length == 0 || (out.length != 0 && !abi.decode(out, (bool)))) revert TransferFailed();
    }
}
