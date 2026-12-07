// Lets the Python checks use the backend's program checker and call-depth limiter.
// Reads a module on stdin. "instrument" writes the limited module to stdout.
// "check" exits 0 if the profile accepts it and 1 with the reason if not.
import { buffer } from 'node:stream/consumers';
import { checkProgram, limitCallDepth, ProfileError } from '../src/wasm-profile.ts';

const program = await buffer(process.stdin);
try {
  if (process.argv[2] === 'instrument') process.stdout.write(limitCallDepth(program));
  else checkProgram(program);
} catch (error) {
  if (!(error instanceof ProfileError)) throw error;
  process.stderr.write(error.message);
  process.exitCode = 1;
}
