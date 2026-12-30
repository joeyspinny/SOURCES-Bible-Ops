/**
 * SOURCES Bible — $0 Google Apps Script Magic-Link Mail Relay
 *
 * Sends 1-click email magic-link sign-in emails directly from a free Gmail account
 * (up to 100 emails/day, ~3,000/month) with full Google SPF/DKIM/DMARC authentication
 * and zero custom domain required.
 *
 * Setup (takes ~2 minutes):
 *   1. Sign in to a dedicated free Gmail account (e.g. sourcesbible.app@gmail.com)
 *      and open https://script.new
 *   2. Replace the default Code.gs contents with this file and click Save.
 *   3. Open Project Settings (gear icon) -> Script properties -> Add script property:
 *        Property: MAIL_WEBHOOK_SECRET
 *        Value:    <a strong random string you also save in Cloudflare>
 *   4. Click Deploy -> New deployment -> Select type: Web app:
 *        - Description: SOURCES Bible Mail Relay
 *        - Execute as:  Me
 *        - Who has access: Anyone
 *      Click Deploy, authorize Gmail/MailApp permission, and copy the Web app URL
 *      (https://script.google.com/macros/s/.../exec).
 *   5. Save both secrets on the `sources-bible-ops` Cloudflare Worker:
 *        MAIL_WEBHOOK_URL    = https://script.google.com/macros/s/.../exec
 *        MAIL_WEBHOOK_SECRET = <the exact same secret from step 3>
 */

function jsonOutput(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload)).setMimeType(
    ContentService.MimeType.JSON
  );
}

function safeEqual(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function doGet() {
  return jsonOutput({
    ok: true,
    service: 'sources-bible-mail-relay',
    remainingQuota: MailApp.getRemainingDailyQuota(),
  });
}

function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) || '';
    if (!raw) {
      return jsonOutput({ ok: false, error: 'missing_body' });
    }

    let body;
    try {
      body = JSON.parse(raw);
    } catch (parseErr) {
      return jsonOutput({ ok: false, error: 'invalid_json' });
    }

    const expectedSecret = PropertiesService.getScriptProperties().getProperty(
      'MAIL_WEBHOOK_SECRET'
    );
    if (!expectedSecret) {
      return jsonOutput({
        ok: false,
        error: 'MAIL_WEBHOOK_SECRET is not configured in Script Properties',
      });
    }
    if (!safeEqual(body && body.secret, expectedSecret)) {
      return jsonOutput({ ok: false, error: 'unauthorized' });
    }

    const to = String((body && body.to) || '').trim();
    const subject = String((body && body.subject) || '').trim().slice(0, 200);
    const text = String((body && body.text) || '').trim();
    const html = String((body && body.html) || '').trim();
    const fromName = String((body && body.fromName) || 'SOURCES Bible')
      .trim()
      .slice(0, 80);

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) || to.length > 256) {
      return jsonOutput({ ok: false, error: 'invalid_recipient' });
    }
    if (!subject || (!text && !html)) {
      return jsonOutput({ ok: false, error: 'missing_subject_or_content' });
    }

    const remainingBefore = MailApp.getRemainingDailyQuota();
    if (remainingBefore <= 0) {
      return jsonOutput({
        ok: false,
        error: 'daily_quota_exhausted',
        remainingQuota: 0,
      });
    }

    const mailOptions = {
      to: to,
      subject: subject,
      body: text || 'Open the HTML version of this email to view your sign-in link.',
      name: fromName,
    };
    if (html) {
      mailOptions.htmlBody = html;
    }

    MailApp.sendEmail(mailOptions);

    return jsonOutput({
      ok: true,
      sent: true,
      remainingQuota: MailApp.getRemainingDailyQuota(),
    });
  } catch (err) {
    return jsonOutput({
      ok: false,
      error: String((err && err.message) || err).slice(0, 250),
    });
  }
}
