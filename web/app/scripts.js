'use client';
import { useEffect } from 'react';

// shortcut: the design's scripts drive the DOM directly and run once per page load,
// convert a section to React components when it needs real data.
export default function Scripts() {
  useEffect(() => {
    import('./site').then(() => Promise.all([import('./hero'), import('./tiles')]));
  }, []);
  return null;
}
