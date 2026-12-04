import json
import re
import unittest
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HTML = (ROOT / "index.html").read_text(encoding="utf-8")
JS = (ROOT / "script.js").read_text(encoding="utf-8")
CSS = (ROOT / "styles.css").read_text(encoding="utf-8")
THANK_YOU = (ROOT / "thank-you.html").read_text(encoding="utf-8")
PUBLIC_TEXT = "\n".join(
    path.read_text(encoding="utf-8")
    for path in [ROOT / "index.html", ROOT / "robots.txt", ROOT / "sitemap.xml"]
)
DOMAIN = "https://california-handymen.com"


class SiteParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()
        self.links = []
        self.assets = []
        self.forms = []
        self._form = None
        self.json_ld = []
        self._json_ld_buffer = None

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if attrs.get("id"):
            self.ids.add(attrs["id"])
        if tag == "a":
            self.links.append(attrs.get("href", ""))
        if tag in {"img", "script", "link"}:
            value = attrs.get("src") or attrs.get("href")
            if value:
                self.assets.append(value)
        if tag == "form":
            self._form = {"id": attrs.get("id"), "labels": 0, "controls": []}
            self.forms.append(self._form)
        if self._form and tag == "label":
            self._form["labels"] += 1
        if self._form and tag in {"input", "select", "textarea"}:
            if attrs.get("type") != "hidden":
                self._form["controls"].append(attrs)
        if tag == "script" and attrs.get("type") == "application/ld+json":
            self._json_ld_buffer = []

    def handle_endtag(self, tag):
        if tag == "form":
            self._form = None
        if tag == "script" and self._json_ld_buffer is not None:
            self.json_ld.append("".join(self._json_ld_buffer))
            self._json_ld_buffer = None

    def handle_data(self, data):
        if self._json_ld_buffer is not None:
            self._json_ld_buffer.append(data)


PARSER = SiteParser()
PARSER.feed(HTML)


class ProductionReadinessTests(unittest.TestCase):
    def test_docker_image_includes_all_server_runtime_modules(self):
        dockerfile = (ROOT / "Dockerfile").read_text()
        self.assertIn("server.js", dockerfile)
        self.assertIn("agent-core.js", dockerfile)
        self.assertIn("voice-intake.js", dockerfile)

    def test_public_urls_use_live_domain_and_canonical(self):
        self.assertNotIn("californiahandymanpro.com", PUBLIC_TEXT)
        self.assertIn(f'<link rel="canonical" href="{DOMAIN}/">', HTML)
        self.assertIn(f"Sitemap: {DOMAIN}/sitemap.xml", PUBLIC_TEXT)

    def test_no_demo_business_or_tracking_placeholders(self):
        forbidden = [
            "(888) 888-8888",
            "+188****8888",
            "123 Main Street",
            "GA_MEASUREMENT_ID",
            "YOUR_PIXEL_ID",
            "AW-CONVERSION_ID",
            "500+ Reviews",
            "BBB A+",
        ]
        source = HTML + JS
        for placeholder in forbidden:
            with self.subTest(placeholder=placeholder):
                self.assertNotIn(placeholder, source)

    def test_no_dead_hash_links(self):
        self.assertNotIn("#", [href.strip() for href in PARSER.links])
        for href in PARSER.links:
            if href.startswith("#"):
                self.assertIn(href[1:], PARSER.ids, f"Missing anchor target: {href}")

    def test_legal_pages_are_real_files(self):
        self.assertIn("privacy.html", PARSER.links)
        self.assertIn("terms.html", PARSER.links)
        self.assertTrue((ROOT / "privacy.html").is_file())
        self.assertTrue((ROOT / "terms.html").is_file())

    def test_every_form_has_bot_visible_honeypot(self):
        self.assertEqual(3, HTML.count('class="hp-field"'))
        self.assertEqual(3, HTML.count('name="fax_number" tabindex="-1" autocomplete="off"'))
        self.assertIn('.hp-field', CSS)

    def test_every_form_requires_recorded_contact_consent(self):
        self.assertEqual(3, HTML.count('name="contact_consent" required'))
        self.assertEqual(3, HTML.count('name="consent_version" value="2026-08-20"'))
        server = (ROOT / "server.js").read_text(encoding="utf-8")
        self.assertIn("Please agree to the contact and website terms.", server)

    def test_unlicensed_status_and_minor_work_limits_are_disclosed(self):
        self.assertGreaterEqual(HTML.count("Not a licensed contractor."), 3)
        self.assertIn("under $1,000 total", HTML)
        self.assertIn("including labor and materials", HTML)
        self.assertIn("no building permit", HTML)
        self.assertIn("Larger projects cannot be divided", HTML)

    def test_service_area_matches_the_santa_clarita_valley(self):
        self.assertIn("Santa Clarita", HTML)
        self.assertIn("Valencia", HTML)
        self.assertIn("Stevenson Ranch", HTML)
        self.assertIn("Castaic", HTML)
        self.assertIn("Serving the Santa Clarita Valley.", HTML)
        data = json.loads(PARSER.json_ld[0])
        area_names = {area["name"] for area in data["areaServed"]}
        self.assertEqual(
            {"Santa Clarita", "Valencia, Santa Clarita", "Stevenson Ranch", "Castaic"},
            area_names,
        )

    def test_local_assets_exist(self):
        missing = []
        for asset in PARSER.assets:
            if asset.startswith(("http://", "https://", "data:")):
                continue
            clean = asset.split("?", 1)[0].lstrip("/")
            if clean and not (ROOT / clean).is_file():
                missing.append(asset)
        self.assertEqual([], missing)

    def test_production_photos_are_optimized_webp(self):
        image_paths = re.findall(r'<img[^>]+src="([^"]+)"', HTML)
        production_photos = [path for path in image_paths if path.startswith("/images/") and path.endswith(".webp")]
        self.assertGreaterEqual(len(production_photos), 3)
        self.assertEqual(len(production_photos), len(set(production_photos)))
        self.assertIn("/images/projects/before-after-furniture.webp", production_photos)
        for asset in production_photos:
            with self.subTest(asset=asset):
                self.assertTrue(asset.endswith(".webp"))
                path = ROOT / asset.lstrip("/")
                self.assertTrue(path.is_file())
                self.assertLess(path.stat().st_size, 200_000)

    def test_json_ld_is_valid_and_contains_no_fake_address(self):
        self.assertEqual(1, len(PARSER.json_ld))
        data = json.loads(PARSER.json_ld[0])
        self.assertEqual(f"{DOMAIN}/", data["url"])
        self.assertNotIn("address", data)
        self.assertNotIn("geo", data)
        self.assertNotIn("aggregateRating", data)

    def test_forms_have_accessible_labels(self):
        self.assertGreaterEqual(len(PARSER.forms), 1)
        for form in PARSER.forms:
            with self.subTest(form=form["id"]):
                self.assertGreaterEqual(form["labels"], len(form["controls"]))
                for control in form["controls"]:
                    self.assertTrue(control.get("id"), control)
                    self.assertTrue(control.get("name"), control)

    def test_form_submission_uses_real_network_request(self):
        self.assertRegex(JS, r"fetch\s*\(\s*API_ENDPOINT")
        self.assertRegex(JS, r"if\s*\(\s*!response\.ok\s*\)")
        self.assertNotIn("Promise.resolve({ success: true })", JS)
        self.assertNotIn("Simulate API", JS)
        self.assertIn("form_type: formType", JS)

    def test_confirmed_leads_redirect_to_conversion_page(self):
        self.assertTrue((ROOT / "thank-you.html").is_file())
        self.assertIn("window.location.assign('/thank-you.html')", JS)
        self.assertGreater(JS.index("payload.success !== true"), JS.index("response.ok"))
        self.assertGreater(JS.index("window.location.assign('/thank-you.html')"), JS.index("await submitToAPI"))
        self.assertIn('<meta name="robots" content="noindex,nofollow">', THANK_YOU)
        self.assertIn("Request received", THANK_YOU)
        self.assertIn("You’re all set.", THANK_YOU)
        self.assertIn("Illustrative service image", THANK_YOU)
        self.assertIn("Not a licensed contractor.", THANK_YOU)
        self.assertIn("under $1,000 total", THANK_YOU)

    def test_content_is_visible_without_javascript(self):
        for selector in [".service-card", ".project-tile"]:
            match = re.search(re.escape(selector) + r"\s*\{([^}]*)\}", CSS, re.S)
            self.assertIsNotNone(match, selector)
            self.assertNotRegex(match.group(1), r"opacity\s*:\s*0\s*;")
        self.assertIn("@media (prefers-reduced-motion: reduce)", CSS)

    def test_browser_voice_call_is_accessible_and_disclosed(self):
        orb = "https://agent.retellai.com/orb/agent_32e8100822dce62a9f089bc2c9?token=9f133ae95f18a693c882fa23777316ba"
        self.assertEqual(1, HTML.count(f'href="{orb}"'))
        self.assertEqual(1, HTML.count('target="_blank" rel="noopener noreferrer"'))
        self.assertIn('id="voice-call"', HTML)
        self.assertIn("Opens in a new tab.", HTML)
        self.assertIn("We only record if you agree.", HTML)
        self.assertIn("not your full street address", HTML)
        self.assertIn("EN&nbsp;&nbsp; ES&nbsp;&nbsp; RU", HTML)
        self.assertIn(".voice-call-card", CSS)

    def test_phone_call_is_primary_and_visible_on_desktop_and_mobile(self):
        phone_href = 'href="tel:+16614853595"'
        self.assertGreaterEqual(HTML.count(phone_href), 4)
        self.assertIn("(661) 485-3595", HTML)
        self.assertIn('class="btn nav-call-cta"', HTML)
        self.assertIn('class="mobile-action-bar"', HTML)
        self.assertIn('class="mobile-call-cta"', HTML)
        self.assertIn("Call now", HTML)
        self.assertIn(".mobile-action-bar", CSS)
        self.assertIn("grid-template-columns: 1fr 1fr", CSS)
        self.assertIn("display: none", CSS)
        data = json.loads(PARSER.json_ld[0])
        self.assertEqual("+16614853595", data["telephone"])

    def test_privacy_policy_names_voice_processor(self):
        privacy = (ROOT / "privacy.html").read_text(encoding="utf-8")
        self.assertIn("Retell AI provides the phone and browser-based automated voice service", privacy)
        self.assertIn("Full intake and retained project capture begin only after clear consent", privacy)
        self.assertIn("but not a street address", privacy)

    def test_paid_conversion_tracking_is_honest_and_lead_only(self):
        tracking_loader = (ROOT / "tracking.loader.js").read_text(encoding="utf-8")
        tracking_config = (ROOT / "tracking.config.js").read_text(encoding="utf-8")
        self.assertIn("googleAdsConversion", tracking_config)
        self.assertIn("googleAdsId", tracking_loader)
        self.assertIn("window.gtag('config', googleAdsId)", tracking_loader)
        self.assertIn("trackConversion(formType, { service: data.service })", JS)
        self.assertNotIn("trackConversion(formType, data)", JS)
        self.assertNotIn("trackConversion('phone_click'", JS)
        self.assertIn("trackEvent('phone_click'", JS)
        self.assertIn("trackEvent('browser_call_start'", JS)
        self.assertIn("payload.success !== true || payload.delivered !== true", JS)


if __name__ == "__main__":
    unittest.main()


class AgentReadyTest(unittest.TestCase):
    """Agent-ready wave (2026-12-04): offers in JSON-LD, /llms.txt, services feed.

    Prices in structured data must always match the priceRange the
    same page declares — one source of truth, no invented numbers.
    aggregateRating is deliberately absent: the site has no honest
    rating base, and fabricating one is forbidden.
    """

    SERVICE_PAGES = [
        "ai-at-home.html", "ai-receptionist-setup.html", "airbnb-tech-setup.html",
        "computer-help.html", "emergency-tech-repair.html", "furniture-assembly.html",
        "home-office-setup.html", "office-it-support.html", "office-moving.html",
        "office-wifi.html", "remote-it-support.html", "smart-home.html",
        "wifi-mesh.html", "workstation-setup.html",
    ]

    @staticmethod
    def _ld_nodes(html):
        nodes = []
        for block in re.findall(r'<script type="application/ld\+json">(.*?)</script>', html, re.S):
            data = json.loads(block)
            nodes.extend(data if isinstance(data, list) else data.get("@graph", [data]))
        return nodes

    def test_every_priced_node_has_offers_matching_its_price_range(self):
        for page in self.SERVICE_PAGES + ["index.html"]:
            html = (ROOT / page).read_text(encoding="utf-8")
            priced = [n for n in self._ld_nodes(html) if isinstance(n, dict) and "priceRange" in n]
            self.assertTrue(priced, f"{page}: no priceRange node found")
            for node in priced:
                self.assertIn("offers", node, f"{page}: offers missing")
                offer = node["offers"]
                first = re.search(r"\$\s?([\d,]+(?:\.\d{2})?)", node["priceRange"])
                self.assertIsNotNone(first)
                self.assertEqual(float(offer["price"]), float(first.group(1).replace(",", "")),
                                 f"{page}: offers.price diverges from priceRange")
                self.assertEqual(offer["priceCurrency"], "USD")
                self.assertEqual(offer["description"], node["priceRange"])
                self.assertNotIn("aggregateRating", node, f"{page}: rating without an honest base")

    def test_llms_txt_lists_every_service_with_phone(self):
        llms = (ROOT / "llms.txt").read_text(encoding="utf-8")
        self.assertIn("+16614853595", llms)
        for page in self.SERVICE_PAGES:
            self.assertIn(f"https://california-handymen.com/{page}", llms, page)

    def test_services_feed_matches_pages(self):
        feed = json.loads((ROOT / "services-feed.json").read_text(encoding="utf-8"))
        self.assertEqual(len(feed["services"]), len(self.SERVICE_PAGES))
        by_url = {s["url"]: s for s in feed["services"]}
        for page in self.SERVICE_PAGES:
            html = (ROOT / page).read_text(encoding="utf-8")
            svc = next(n for n in self._ld_nodes(html)
                       if isinstance(n, dict) and n.get("@type") == "Service")
            entry = by_url[svc["url"]]
            self.assertEqual(entry["price"], svc["offers"]["price"], page)
            self.assertEqual(entry["priceNote"], svc["priceRange"], page)
