import crypto from "node:crypto";
import fs from "node:fs";
import puppeteer from "puppeteer-core";

const CERT = "/home/georg/src/campfire/certs/cert.pem";
const spki = crypto
  .createHash("sha256")
  .update(new crypto.X509Certificate(fs.readFileSync(CERT)).publicKey.export({ type: "spki", format: "der" }))
  .digest("base64");
const ORIGIN = "localhost:8443";

const browser = await puppeteer.launch({
  executablePath: "/usr/bin/chromium",
  headless: true,
  ignoreHTTPSErrors: true,
  args: [
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--use-fake-ui-for-media-stream",
    "--use-fake-device-for-media-stream",
    "--ignore-certificate-errors",
    `--ignore-certificate-errors-spki-list=${spki}`,
    `--origin-to-force-quic-on=${ORIGIN}`,
  ],
});
try {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.goto(`https://${ORIGIN}/play/office/?name=aboutcheck&color=%23e05f38`, {
    waitUntil: "domcontentloaded",
  });
  await page.waitForFunction(() => document.querySelector("#profile-btn svg, #profile-btn canvas") !== null, {
    timeout: 20000,
  });
  await page.click("#profile-btn");
  await new Promise((r) => setTimeout(r, 300));
  await page.click(".about-link");
  await new Promise((r) => setTimeout(r, 300));
  const order = await page.evaluate(() => {
    const card = document.querySelector(".about-card");
    const labels = [...card.querySelectorAll(".about-label")].map((l) => l.textContent);
    return labels.join(" > ");
  });
  console.log("section order:", order);
  await browser.close();
} finally {
  await browser.close().catch(() => {});
}
