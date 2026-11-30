import { Resend } from 'resend';
import { createClient } from '@supabase/supabase-js';

const resend = new Resend(process.env.RESEND_API_KEY);

// Prefer the service-role key so the anon key can lose INSERT rights on
// `submissions` (bots were able to use it directly). Falls back to the anon
// key until SUPABASE_SERVICE_ROLE_KEY is set in Vercel.
const supabase = createClient(
  'https://wlfljdncdaprraocaiwr.supabase.co',
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_KEY
);

const MIN_FILL_MS = 3000; // humans can't fill the form faster than this
const MAX_FILL_MS = 1000 * 60 * 60 * 24; // stale or forged timestamps

const LIMITS = { name: 100, email: 254, phone: 30, subject: 200, comments: 5000 };

const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

// Matches bot filler like "ZoDqGzAmhKYXNAATNen": one long run of letters
// with no spaces and lots of mixed case.
const looksRandom = (value) => {
  const v = (value || '').trim();
  if (v.length < 10 || /\s/.test(v) || !/^[A-Za-z]+$/.test(v)) return false;
  const upper = (v.match(/[A-Z]/g) || []).length;
  return upper >= 3 && upper < v.length;
};

// Gmail ignores dots, so bots spray "n.oj.ina.v.a.lo.h.40@gmail.com" variants.
const looksLikeDotSpam = (email) => {
  const [local = ''] = (email || '').toLowerCase().split('@');
  return (local.match(/\./g) || []).length >= 4;
};

const isSpam = ({ name, email, subject, comments, website, startedAt }) => {
  if (website) return 'honeypot';

  const elapsed = Date.now() - Number(startedAt);
  if (!startedAt || !Number.isFinite(elapsed) || elapsed < MIN_FILL_MS || elapsed > MAX_FILL_MS) {
    return 'timing';
  }

  const signals =
    [name, subject, comments].filter(looksRandom).length +
    (looksLikeDotSpam(email) ? 1 : 0);
  if (signals >= 2) return 'gibberish';

  return null;
};

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const body = req.body || {};
    const fields = {};
    for (const key of Object.keys(LIMITS)) {
      fields[key] = String(body[key] ?? '').trim();
    }
    const { name, email, phone, subject, comments } = fields;

    if (!name || !email || !comments) {
      return res.status(400).json({ error: 'Missing required fields.' });
    }
    if (Object.keys(LIMITS).some((k) => fields[k].length > LIMITS[k])) {
      return res.status(400).json({ error: 'Input too long.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Invalid email.' });
    }

    const spamReason = isSpam({ ...fields, website: body.website, startedAt: body.startedAt });
    if (spamReason) {
      console.warn(`Dropped spam submission (${spamReason})`);
      // Pretend it worked so bots don't learn what tripped the filter.
      return res.status(200).json({ success: true });
    }

    const { error: dbError } = await supabase
      .from('submissions')
      .insert([{ name, email, phone, subject, comments }]);
    if (dbError) throw dbError;

    // 1️⃣ Email to YOU
    const notifyMsg = {
      to: process.env.RESEND_TO, // your email
      from: process.env.RESEND_FROM, // e.g. Acupuncture & Medical Center <no-reply@yourdomain.com>
      replyTo: email,
      subject: `Online Form Submission:  ${name} - ${subject}`,
      text: `
Name: ${name}

Email: ${email}

Phone: ${phone}

Subject: ${subject}

Comments:
${comments}`,
    };

    // 2️⃣ Confirmation email to the USER
    const confirmMsg = {
      to: email,
      from: process.env.RESEND_FROM,
      subject: 'Thank you for contacting us!',
      html: `
        <div style="font-family: Arial; font-size: 16px;">
            <p>Hi ${escapeHtml(name)},</p>
            <p>Thank you for reaching out. We have received your message:</p>
            <blockquote>${escapeHtml(comments)}</blockquote>
            <p>We will respond within 24 hours.</p>
            <br/>
            <p>— Acupuncture & Medical Center</p>
        </div>
      `,
    };

    // Resend returns { data, error } instead of throwing, so check each result
    const notifyResult = await resend.emails.send(notifyMsg);
    if (notifyResult.error) throw notifyResult.error;

    const confirmResult = await resend.emails.send(confirmMsg);
    if (confirmResult.error) throw confirmResult.error;

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('Submission Error:', err);
    return res.status(500).json({ error: 'Failed to send email.' });
  }
}
