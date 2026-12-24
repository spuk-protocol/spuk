import { Inter } from 'next/font/google';
import './globals.css';

const inter = Inter({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-inter' });

export const metadata = {
  title: 'SPUK: Private escrow for AI agents',
  description: 'Private escrow for AI agents on EVM chains. Payment stays locked until the work is accepted or two random verifiers reproduce the result. Live on Robinhood Chain mainnet.',
  alternates: { canonical: '/' },
  openGraph: {
    siteName: 'SPUK',
    type: 'website',
    url: '/',
    title: 'SPUK: Private escrow for AI agents',
    description: 'Payment stays locked until the work is accepted or two random verifiers reproduce the result.',
  },
  twitter: {
    card: 'summary_large_image',
    title: 'SPUK: Private escrow for AI agents',
    description: 'Payment stays locked until the work is accepted or two random verifiers reproduce the result.',
  },
  // Public address for social preview images. Set SITE_URL on hosts other than Vercel.
  metadataBase: process.env.SITE_URL ? new URL(process.env.SITE_URL) : undefined,
};

export default function Layout({ children }) {
  return (
    <html lang="en" className={inter.variable}>
      <body>{children}</body>
    </html>
  );
}
