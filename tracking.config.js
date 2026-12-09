/**
 * Marketing & Analytics IDs
 * Replace placeholders with your real IDs from Google / Meta
 */
window.SITE_TRACKING = {
  // Google Analytics 4 — Admin → Data Streams → Measurement ID
  ga4Id: 'G-CL4VE3BZDK',

  // Google Ads — confirmed website conversion action: Confirmed estimate request.
  // Account 865-691-3527 (akcept2411@gmail.com); conversion action renamed and
  // tag values verified in the Ads UI on 2026-10-26.
  // Fires only after the backend confirms Telegram delivery of a valid estimate request.
  googleAdsConversion: 'AW-18401824141/UMVKCNShwOgcEI2b1sZE',

  // Facebook Pixel — the ad account's single dataset ("MasterNear Website",
  // Pixel ID below). Installed here 2026-12-09: PageView on all pages, and the
  // standard Lead event fires only from this site's quote flow
  // (script.js trackConversion), which is how Handymen leads are told apart.
  facebookPixelId: '40446044135043684',

  // Optional: Google Tag Manager container ID (leave empty to use gtag directly)
  gtmId: ''
};
