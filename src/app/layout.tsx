import type { Metadata } from "next";
import { Inter } from "next/font/google";

import "./globals.css";
import "./agent-orb.css";
import "./preloader.css";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Swarms",
  description: "A paid execution layer for autonomous agents — Agent Capability Cloud.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en" className={inter.variable}>
      <body className="min-h-screen bg-canvas font-sans text-foreground antialiased">{children}</body>
    </html>
  );
}
