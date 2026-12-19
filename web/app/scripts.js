'use client';
import { useEffect } from 'react';

// shortcut: the design's scripts drive the DOM directly and run once per page load,
// convert a section to React components when it needs real data.
export default function Scripts() {
  useEffect(() => {
    // The loading screen never outlives a script that fails or stalls.
    const lift = () => document.getElementById('loader')?.classList.add('done');
    setTimeout(lift, 12000);
    import('./site').then(() => Promise.all([import('./hero'), import('./tiles'), import('./dapp'), import('./hand')])).catch(lift);
  }, []);
  return null;
}
