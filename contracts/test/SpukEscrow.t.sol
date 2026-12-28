// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.39;

import {SpukEscrow} from "../src/SpukEscrow.sol";

interface Vm {
    function prank(address) external;
    function warp(uint256) external;
    function deal(address, uint256) external;
}

// Test token: returns nothing from transfers, like USDT; `fee` is burned on each transfer.
contract Token {
    mapping(address => uint256) public balanceOf;
    uint256 public fee;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function setFee(uint256 fee_) external {
        fee = fee_;
    }

    function transfer(address to, uint256 amount) external {
        move(msg.sender, to, amount);
    }

    function transferFrom(address from, address to, uint256 amount) external {
        move(from, to, amount);
    }

    function move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        balanceOf[to] += amount - fee;
    }
}

// A seller that tries to withdraw twice while it is being paid.
contract Greedy {
    SpukEscrow escrow;
    bool public reentered;

    constructor(SpukEscrow e) {
        escrow = e;
    }

    function deliver(uint256 id) external {
        escrow.deliver(id, bytes32("d"));
    }

    function take() external {
        escrow.withdraw(address(0));
    }

    receive() external payable {
        try escrow.withdraw(address(0)) {
            reentered = true;
        } catch {}
    }
}

contract SpukEscrowTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    address constant ETH = address(0);
    address constant BUYER = address(0xB1);
    address constant SELLER = address(0x5E);
    address constant ARBITER = address(0xA2);

    SpukEscrow escrow = new SpukEscrow(ARBITER, 500);
    Token token = new Token();

    function setUp() public {
        vm.deal(BUYER, 10 ether);
        token.mint(BUYER, 1000);
        // The tests lock 1 ether and a few token units: raise the limits the contract starts with.
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 10 ether);
        vm.prank(ARBITER);
        escrow.setMaxAmount(address(token), 1000);
    }

    function create() internal returns (uint256) {
        vm.prank(BUYER);
        return escrow.createTask{value: 1 ether}(SELLER, ETH, 1 ether, bytes32("terms"), uint64(block.timestamp + 1 days));
    }

    function delivered() internal returns (uint256 id) {
        id = create();
        vm.prank(SELLER);
        escrow.deliver(id, bytes32("digest"));
    }

    function disputed() internal returns (uint256 id) {
        id = delivered();
        vm.prank(BUYER);
        escrow.dispute{value: 0.05 ether}(id);
    }

    function expect(uint256 toBuyer, uint256 toSeller) internal view {
        require(escrow.credit(ETH, BUYER) == toBuyer, "buyer credit");
        require(escrow.credit(ETH, SELLER) == toSeller, "seller credit");
    }

    // The call must revert when `who` sends it.
    function denied(address who, bytes memory data) internal {
        vm.prank(who);
        (bool ok,) = address(escrow).call(data);
        require(!ok, "was allowed");
    }

    function testBuyerReleasesAndSellerWithdraws() public {
        uint256 id = delivered();
        vm.prank(BUYER);
        escrow.release(id);
        expect(0, 1 ether);
        vm.prank(SELLER);
        escrow.withdraw(ETH);
        require(SELLER.balance == 1 ether);
        denied(SELLER, abi.encodeCall(escrow.withdraw, (ETH)));
        denied(BUYER, abi.encodeCall(escrow.release, (id)));
    }

    function testAutoReleaseOnlyAfterReview() public {
        uint256 id = delivered();
        vm.warp(block.timestamp + 72 hours);
        denied(SELLER, abi.encodeCall(escrow.expire, (id)));
        vm.warp(block.timestamp + 1);
        escrow.expire(id);
        expect(0, 1 ether);
    }

    function testRefundWhenNotDelivered() public {
        uint256 id = create();
        denied(BUYER, abi.encodeCall(escrow.expire, (id)));
        vm.warp(block.timestamp + 1 days + 1);
        denied(SELLER, abi.encodeCall(escrow.deliver, (id, bytes32("late"))));
        escrow.expire(id);
        expect(1 ether, 0);
    }

    function testArbiterPaysBuyer() public {
        uint256 id = disputed();
        vm.prank(ARBITER);
        escrow.resolve(id, false);
        expect(1.05 ether, 0);
    }

    function testArbiterPaysSellerWithBond() public {
        uint256 id = disputed();
        vm.prank(ARBITER);
        escrow.resolve(id, true);
        expect(0, 1.05 ether);
    }

    function testSilentArbiterSplitsAndReturnsBond() public {
        uint256 id = disputed();
        vm.warp(block.timestamp + 7 days + 1);
        denied(ARBITER, abi.encodeCall(escrow.resolve, (id, true)));
        escrow.expire(id);
        expect(0.55 ether, 0.5 ether);
    }

    function testWrongCallerAndWrongTime() public {
        uint256 id = delivered();
        denied(SELLER, abi.encodeCall(escrow.release, (id)));
        denied(SELLER, abi.encodeCall(escrow.dispute, (id)));
        denied(BUYER, abi.encodeCall(escrow.dispute, (id))); // no bond
        denied(BUYER, abi.encodeCall(escrow.resolve, (id, false)));
        denied(SELLER, abi.encodeCall(escrow.deliver, (id, bytes32("twice"))));
        vm.warp(block.timestamp + 72 hours + 1);
        denied(BUYER, abi.encodeCall(escrow.dispute, (id)));
        denied(BUYER, abi.encodeCall(escrow.expire, (99)));
    }

    // A tiny amount rounds up to a bond of 1 unit, never to a free dispute.
    function testTinyTaskStillNeedsABond() public {
        vm.prank(BUYER);
        uint256 id = escrow.createTask{value: 1}(SELLER, address(0), 1, 0, uint64(block.timestamp + 1 days));
        vm.prank(SELLER);
        escrow.deliver(id, bytes32("d"));
        denied(BUYER, abi.encodeCall(escrow.dispute, (id)));
        vm.prank(BUYER);
        escrow.dispute{value: 1}(id);
    }

    function testTokenTask() public {
        vm.prank(BUYER);
        uint256 id = escrow.createTask(SELLER, address(token), 100, 0, uint64(block.timestamp + 1 days));
        require(token.balanceOf(address(escrow)) == 100);
        vm.prank(BUYER);
        escrow.release(id);
        vm.prank(SELLER);
        escrow.withdraw(address(token));
        require(token.balanceOf(SELLER) == 100 && token.balanceOf(address(escrow)) == 0);
    }

    function testRejectsBadDeposits() public {
        uint64 later = uint64(block.timestamp + 1 days);
        token.setFee(1);
        denied(BUYER, abi.encodeCall(escrow.createTask, (SELLER, address(token), 100, 0, later)));
        denied(BUYER, abi.encodeCall(escrow.createTask, (SELLER, address(0xC0DE), 100, 0, later))); // no code
        denied(BUYER, abi.encodeCall(escrow.createTask, (SELLER, ETH, 1 ether, 0, later))); // no value sent
    }

    // The limit starts at 0.1 ether for ETH and a token is not accepted until the arbiter allows it.
    function testStartingLimits() public {
        SpukEscrow fresh = new SpukEscrow(ARBITER, 500);
        uint64 later = uint64(block.timestamp + 1 days);
        require(fresh.maxAmount(ETH) == 0.1 ether && fresh.maxAmount(address(token)) == 0);
        vm.prank(BUYER);
        fresh.createTask{value: 0.1 ether}(SELLER, ETH, 0.1 ether, 0, later); // exactly the limit
        vm.prank(BUYER);
        try fresh.createTask{value: 0.1 ether + 1}(SELLER, ETH, 0.1 ether + 1, 0, later) {
            revert("over the limit was allowed");
        } catch {}
        vm.prank(BUYER);
        try fresh.createTask(SELLER, address(token), 1, 0, later) {
            revert("a token without a limit was allowed");
        } catch {}
    }

    function testOnlyTheArbiterSetsTheLimit() public {
        vm.prank(BUYER);
        try escrow.setMaxAmount(ETH, 100 ether) {
            revert("was allowed");
        } catch {}
        vm.prank(SELLER);
        try escrow.setMaxAmount(address(token), 1) {
            revert("was allowed");
        } catch {}
        require(escrow.maxAmount(ETH) == 10 ether);
    }

    function testTheLimitMovesBothWays() public {
        uint64 later = uint64(block.timestamp + 1 days);
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 0.5 ether);
        vm.prank(BUYER);
        try escrow.createTask{value: 1 ether}(SELLER, ETH, 1 ether, 0, later) {
            revert("over the lowered limit was allowed");
        } catch {}
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 0); // stops new tasks
        vm.prank(BUYER);
        try escrow.createTask{value: 1}(SELLER, ETH, 1, 0, later) {
            revert("a stopped token was allowed");
        } catch {}
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 2 ether);
        vm.prank(BUYER);
        escrow.createTask{value: 2 ether}(SELLER, ETH, 2 ether, 0, later);
    }

    // A lowered limit does not touch tasks that are already open.
    function testLoweringTheLimitKeepsOpenTasks() public {
        uint256 id = delivered();
        vm.prank(ARBITER);
        escrow.setMaxAmount(ETH, 1);
        vm.prank(BUYER);
        escrow.release(id);
        vm.prank(SELLER);
        escrow.withdraw(ETH);
        require(SELLER.balance == 1 ether);
    }

    function testIdsAreNotInSequence() public {
        uint256 a = create();
        uint256 b = create(); // same buyer, same terms, same block
        require(a != b && b != a + 1, "in sequence");
        require(a != 0 && b != 0 && a < 1 << 60 && b < 1 << 60, "not 60 bits");
        require(escrow.taskCount() == 2 && escrow.taskIds(1) == a && escrow.taskIds(2) == b, "list");
        (address buyer,,,,,,,,) = escrow.tasks(1);
        require(buyer == address(0), "task 1 exists");
    }

    function testTaskCode() public view {
        code(0, "SPUK-000000000000");
        code(6, "SPUK-000000000006");
        code((1 << 60) - 1, "SPUK-ZZZZZZZZZZZZ");
        code(0x1234567890ABCDE, "SPUK-28T5CY4GNF6Y");
    }

    function code(uint256 id, string memory expected) internal view {
        require(keccak256(bytes(escrow.taskCode(id))) == keccak256(bytes(expected)), expected);
    }

    function testNoReentryOnWithdraw() public {
        Greedy g = new Greedy(escrow);
        vm.prank(BUYER);
        uint256 id =
            escrow.createTask{value: 1 ether}(address(g), ETH, 1 ether, 0, uint64(block.timestamp + 1 days));
        create(); // another buyer's money must stay
        g.deliver(id);
        vm.prank(BUYER);
        escrow.release(id);
        g.take();
        require(!g.reentered() && address(g).balance == 1 ether && address(escrow).balance == 1 ether);
    }
}
