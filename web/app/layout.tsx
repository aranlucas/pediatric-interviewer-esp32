import { StrictMode } from "react";
import type { Metadata, Viewport } from "next";
import { DM_Sans, Manrope } from "next/font/google";

import "./globals.css";

const display = Manrope({
  variable: "--font-display",
  subsets: ["latin"],
});

const body = DM_Sans({
  variable: "--font-body",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Angry Cat Oral Boards",
  description: "Voice-first pediatric dentistry oral-board practice.",
  applicationName: "Angry Cat Oral Boards",
  referrer: "strict-origin-when-cross-origin",
  metadataBase: new URL("https://boards-api.lucasarango.space/"),
  openGraph: {
    type: "website",
    title: "Angry Cat Oral Boards",
    description: "Rehearse a synthetic case aloud and review the interview.",
    images: [
      {
        url: "/cover.jpg",
        width: 1440,
        height: 613,
        alt: "The orange Angry Cat examiner with a microphone, a model tooth and a set of study cards.",
      },
    ],
  },
  twitter: { card: "summary_large_image" },
  icons: {
    icon: "/icon.svg",
    apple: "/apple-touch-icon.png",
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: "#09172e",
};

type RootLayoutProps = { children: React.ReactNode };

export default function RootLayout({ children }: Readonly<RootLayoutProps>) {
  return (
    <html lang="en">
      <body className={`${display.variable} ${body.variable}`}>
        <StrictMode>{children}</StrictMode>
      </body>
    </html>
  );
}
