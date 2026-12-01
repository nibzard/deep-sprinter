import type { Metadata } from 'next';
import type { ReactElement, ReactNode } from 'react';
import './globals.css';

export const metadata: Metadata = {
  title: 'Deep Sprinter',
  description: 'Follow your research as evidence comes in.',
};

export default function RootLayout({ children }: { children: ReactNode }): ReactElement {
  return (
    <html lang="en">
      <body>
        <header className="site-header">
          <div className="site-brand"><span aria-hidden="true" />Deep Sprinter</div>
        </header>
        {children}
      </body>
    </html>
  );
}
