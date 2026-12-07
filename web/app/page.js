import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Scripts from './scripts';

export default function Page() {
  // Our own static file. Never put user input in it. Read on each render so dev shows edits.
  const markup = readFileSync(join(process.cwd(), 'app/markup.html'), 'utf8');
  return (
    <>
      <div dangerouslySetInnerHTML={{ __html: markup }} />
      <Scripts />
    </>
  );
}
