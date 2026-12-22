import type { Metadata } from "next";
import { Figtree, Noto_Serif_Display } from "next/font/google";
import "./globals.css";
import dynamic from "next/dynamic";
import Script from "next/script";
import { GoogleTagManager } from "@next/third-parties/google";
import Navbar from "@/components/Navbar";

const GTAG_ID = "GT-T8ZJVVT9";
const GOOGLE_ADS_ID = "AW-18325090177";
const GA4_ID = "G-2PY7N0E5WE";
const GTM_ID = process.env.NEXT_PUBLIC_GTM_ID;

// Below-the-fold / non-critical → defer JS to shrink the initial bundle.
const Footer = dynamic(() => import("@/components/Footer"));
const MobileBottomNav = dynamic(() => import("@/components/MobileBottomNav"));
const ConsentManager = dynamic(() => import("@/components/ConsentManager"));
const GoogleOneTap = dynamic(() => import("@/components/GoogleOneTap"));
import { WixClientContextProvider } from "@/context/wixContext";
import { ToastProvider } from "@/components/Toast";
import { FloatingReelProvider } from "@/components/FloatingReel";
import AnnouncementBar from "@/components/AnnouncementBar";
const PendingReviewFlusher = dynamic(
  () => import("@/components/PendingReviewFlusher")
);
// The site's single bag drawer + checkout modal (each loads on first use).
const CommerceOverlays = dynamic(() => import("@/components/CommerceOverlays"));
const CoinsCongratsPopup = dynamic(() => import("@/components/CoinsCongratsPopup"));
const CoinsIntroPopup = dynamic(() => import("@/components/CoinsIntroPopup"));
const CoinsAutoGrant = dynamic(() => import("@/components/CoinsAutoGrant"));

const SITE_URL = (
  process.env.NEXT_PUBLIC_SITE_URL || "https://www.viorajewel.in"
).replace(/\/$/, "");

// Body, prices and buttons: compact and friendly, with clear numerals and a ₹ glyph.
const bodyFont = Figtree({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-body",
  display: "swap",
});

// Headings: high-contrast display serif. No 700 is loaded, so `font-bold`
// headings resolve to 600 instead of looking heavy.
const headingFont = Noto_Serif_Display({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  style: ["normal", "italic"],
  variable: "--font-heading",
  display: "swap",
});

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    // Kept under 60 chars so Google doesn't truncate it, with the primary
    // keyword ("Artificial Jewellery") inside the first 30 characters.
    default: "Artificial Jewellery & Necklace Sets Online | Viora Jewel",
    template: "%s | Viora Jewel",
  },
  // ~150 chars: fits Google's snippet without truncation, leads with a CTA and
  // the core keywords, keeps the free-shipping + exchange hooks.
  description:
    "Shop premium artificial & fashion jewellery online — necklace sets, earrings & bridal sets for women. Free delivery on prepaid orders, COD available, 48-hour exchange.",
  applicationName: "Viora Jewel",
  keywords: [
    "Viora Jewel",
    "Artificial Jewellery",
    "Imitation Jewellery",
    "Artificial Jewellery Online",
    "Online Artificial Jewellery Set",
    "Fashion Jewelry",
    "Jewellery Online",
    "Jewellery Website",
    "Necklace",
    "Necklace set for women",
    "Long Necklace",
    "Stone Necklace Set",
    "Bridal Jewellery Set",
    "Jewellery Set",
    "Earrings",
    "Earrings for women",
    "Jewellery for Rakhi",
    "Rakhi Jewellery",
    "affordable jewellery India",
    "jewellery gifting",
  ],
  authors: [{ name: "Viora Jewel" }],
  openGraph: {
    type: "website",
    siteName: "Viora Jewel",
    title: "Viora Jewel — Artificial Jewellery, Necklace Sets & Earrings Online",
    description:
      "Shop premium artificial & fashion jewellery online — necklace sets for women, earrings, long & stone necklace sets, bridal sets and Rakhi gifts. Free shipping across India. Easy 48-hour exchange.",
    url: SITE_URL,
    locale: "en_IN",
    images: [
      {
        url: "/banner-optimized.jpg",
        width: 1200,
        height: 630,
        alt: "Viora Jewel — artificial & fashion jewellery, necklace sets, earrings and gifts",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Viora Jewel — Artificial Jewellery, Necklace Sets & Earrings",
    description:
      "Premium artificial & fashion jewellery online — necklace sets for women, earrings, bridal sets & Rakhi gifts. Free shipping across India.",
    images: ["/banner-optimized.jpg"],
  },
  robots: {
    index: true,
    follow: true,
    // Also declared on the generic robots tag (not just googleBot) so every
    // crawler + Google Discover can show large image previews — worth it for a
    // visual jewellery catalogue.
    "max-image-preview": "large",
    "max-snippet": -1,
    "max-video-preview": -1,
    googleBot: {
      index: true,
      follow: true,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
};

const organizationSchema = {
  "@context": "https://schema.org",
  "@type": "Organization",
  name: "Viora Jewel",
  alternateName: "Viora Jewels",
  url: SITE_URL,
  logo: `${SITE_URL}/logo%20compressed.png`,
  // No `email` in this schema: it is on every page, and Meta Pixel's automatic
  // matching picked it up and sent it as each visitor's own email.
  description:
    "Viora Jewel is an Indian direct-to-consumer brand offering affordable artificial and fashion jewellery for women — necklace sets, long and stone necklace sets, earrings, bridal jewellery sets and Rakhi gifts. Pieces are crafted from premium brass with high-quality rhodium plating and original glass stones, with free shipping across India and an easy 48-hour exchange on damaged or incorrect items.",
  address: {
    "@type": "PostalAddress",
    streetAddress: "38C B.T. Road (Kalpana Apartment), 1st Floor, Flat 1A",
    addressLocality: "Kolkata",
    addressRegion: "West Bengal",
    postalCode: "700056",
    addressCountry: "IN",
  },
  contactPoint: {
    "@type": "ContactPoint",
    contactType: "customer support",
    areaServed: "IN",
    availableLanguage: ["English", "Hindi"],
    url: `${SITE_URL}/contact`,
  },
  openingHoursSpecification: [
    {
      "@type": "OpeningHoursSpecification",
      dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
      opens: "09:00",
      closes: "18:00",
    },
    {
      "@type": "OpeningHoursSpecification",
      dayOfWeek: "Saturday",
      opens: "10:00",
      closes: "16:00",
    },
  ],
  sameAs: [
    "https://www.instagram.com/_viorajewels_",
    "https://www.facebook.com/profile.php?id=61589962820647",
  ],
};

const websiteSchema = {
  "@context": "https://schema.org",
  "@type": "WebSite",
  name: "Viora Jewel",
  url: SITE_URL,
  inLanguage: "en-IN",
  publisher: { "@type": "Organization", name: "Viora Jewel" },
  potentialAction: {
    "@type": "SearchAction",
    target: `${SITE_URL}/list?q={search_term_string}`,
    "query-input": "required name=search_term_string",
  },
};

const globalSchema = {
  "@context": "https://schema.org",
  "@graph": [organizationSchema, websiteSchema],
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en-IN"
      className={`${bodyFont.variable} ${headingFont.variable} w-full max-w-[100vw]`}
    >
      {GTM_ID && <GoogleTagManager gtmId={GTM_ID} />}
      <head>
        {/* Committed light design (off-white #F8F8F8). Declaring the scheme
            stops browsers/OS dark mode from auto-darkening native form controls,
            selects and scrollbars, which otherwise clash with the light UI. */}
        <meta name="color-scheme" content="light" />
        {/* Brand plum in the mobile browser UI (address bar / task switcher);
            mirrors the Web App Manifest theme_color. */}
        <meta name="theme-color" content="#9B1B30" />

        {/* Warm up connections to the third-party origins we hit on nearly every
            page, so the TLS/DNS handshake is already done when the request fires.
            static.wixstatic.com serves the product imagery (helps LCP); the other
            two are the analytics/pixel scripts. Fonts are self-hosted by
            next/font, so no Google Fonts preconnect is needed. */}
        <link
          rel="preconnect"
          href="https://static.wixstatic.com"
          crossOrigin="anonymous"
        />
        <link rel="dns-prefetch" href="https://static.wixstatic.com" />
        <link rel="preconnect" href="https://www.googletagmanager.com" />
        <link rel="dns-prefetch" href="https://connect.facebook.net" />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(globalSchema) }}
        />
        <Script
          src={`https://www.googletagmanager.com/gtag/js?id=${GTAG_ID}`}
          strategy="afterInteractive"
        />
        <Script id="gtag-init" strategy="afterInteractive">
          {`
            window.dataLayer = window.dataLayer || [];
            function gtag(){dataLayer.push(arguments);}
            gtag('js', new Date());
            // Consent Mode v2 default — read any previously saved choice so a
            // returning visitor's decision applies BEFORE tags fire. Fresh
            // visitors default to granted (matches our opt-out model); the
            // consent banner lets them dial it back, which pushes an update.
            var __vc = { analytics: true, marketing: true };
            try {
              var __vr = localStorage.getItem('viora_consent_v1');
              if (__vr) {
                var __vp = JSON.parse(__vr);
                __vc = { analytics: __vp.analytics !== false, marketing: __vp.marketing !== false };
              }
            } catch (e) {}
            gtag('consent', 'default', {
              ad_storage: __vc.marketing ? 'granted' : 'denied',
              ad_user_data: __vc.marketing ? 'granted' : 'denied',
              ad_personalization: __vc.marketing ? 'granted' : 'denied',
              analytics_storage: __vc.analytics ? 'granted' : 'denied',
            });
            gtag('config', '${GTAG_ID}');
            gtag('config', '${GOOGLE_ADS_ID}');
            gtag('config', '${GA4_ID}');
          `}
        </Script>
      </head>
      <body className={`${bodyFont.className} w-full max-w-[100vw]`}>
        {/* Skip link: first focusable element, lets keyboard/screen-reader
            users jump past the nav straight to page content. Hidden until
            focused via Tab. */}
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:absolute focus:z-[100] focus:top-3 focus:left-3 focus:rounded-md focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[#9B1B30] focus:shadow-lg focus:ring-2 focus:ring-[#9B1B30]"
        >
          Skip to content
        </a>
        <WixClientContextProvider>
          <ToastProvider>
            <PendingReviewFlusher />
            <AnnouncementBar />

            <FloatingReelProvider>
              <Navbar />
              <main id="main" className="w-full max-w-[100vw] pb-20 md:pb-0">
                {children}
              </main>
              <Footer />
              <MobileBottomNav />
              <CommerceOverlays />
              <CoinsCongratsPopup />
              <CoinsIntroPopup />
              <CoinsAutoGrant />
            </FloatingReelProvider>
          </ToastProvider>
          <GoogleOneTap />
        </WixClientContextProvider>
        <ConsentManager />
      </body>
    </html>
  );
}
