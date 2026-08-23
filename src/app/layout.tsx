import type { Metadata } from "next";

import "./globals.css";

export const metadata: Metadata = {
  title: "Symbiotic",
  description: "A note editor where every feature is a plugin.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
