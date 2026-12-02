import type { Metadata } from "next";
import localFont from "next/font/local";
import "./globals.css";

const geistSans = localFont({
  src: "./fonts/GeistVF.woff",
  variable: "--font-geist-sans",
  weight: "100 900",
});
const geistMono = localFont({
  src: "./fonts/GeistMonoVF.woff",
  variable: "--font-geist-mono",
  weight: "100 900",
});

export const metadata: Metadata = {
  title: "qPCR Plate Planner - Lay Out qPCR Experiments",
  description: "Plan qPCR plates: lay out samples, targets and technical replicates with NTC and no-RT controls, multiplex probe assays with dye checks, and export a CSV or QuantStudio plate-setup file. 96- and 384-well.",
  keywords: ["qPCR", "RT-qPCR", "plate layout", "qPCR plate planner", "multiplex qPCR", "QuantStudio", "NTC", "no-RT control", "96-well", "384-well", "lab tool"],
  applicationName: "qPCR Plate Planner",
  authors: [{ name: "Chris Olsen" }], // TODO: Update with actual author info
  // Add other relevant metadata fields as needed
  // openGraph: { ... },
  // twitter: { ... },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebApplication',
    name: 'qPCR Plate Planner',
    description: metadata.description,
    applicationCategory: 'ScienceApplication',
    operatingSystem: 'All', // Assuming it's web-based
    url: 'https://www.plate.mcvcllmhgb.com', // TODO: Update with your actual domain
    // Add other relevant schema properties
  };

  return (
    <html lang="en">
      <head>
        {/* Add JSON-LD structured data */}
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
        />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased`}
      >
        {children}
      </body>
    </html>
  );
}
