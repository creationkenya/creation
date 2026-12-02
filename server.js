require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const axios = require('axios');

const app = express();

const NEPTUNE_BASE_URL = 'https://api.neptunepay.co.ke/api/v1';
const UPSTREAM_TIMEOUT_MS = 15000;

const PUBLIC_KEY = process.env.NEPTUNEPAY_PUBLIC_KEY;
const SECRET_KEY = process.env.NEPTUNEPAY_SECRET_KEY;

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '10kb' }));

function normalizeKenyanPhone(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  if (/^0[17]\d{8}$/.test(digits)) return digits;
  if (/^254[17]\d{8}$/.test(digits)) return `0${digits.slice(3)}`;
  return null;
}

function sanitizeAlphanumeric(value, maxLength = 32) {
  return String(value ?? '')
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, maxLength);
}

function signNeptunePayload(rawBody) {
  if (!PUBLIC_KEY || !SECRET_KEY) {
    const err = new Error('NeptunePay API credentials are not configured.');
    err.statusCode = 500;
    throw err;
  }

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const nonce = crypto.randomUUID();
  const signature = crypto
    .createHmac('sha256', SECRET_KEY)
    .update(`${timestamp}.${nonce}.${rawBody}`)
    .digest('hex');

  return {
    'Content-Type': 'application/json',
    'x-public-key': PUBLIC_KEY,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  };
}

async function neptuneStkPush({ orderId, phone, amount, reference, description }) {
  const body = {
    phone,
    amount,
    ...(reference ? { reference } : {}),
    ...(description ? { description } : {}),
  };

  const rawBody = JSON.stringify(body);
  const authHeaders = signNeptunePayload(rawBody);

  const { data } = await axios.post(
    `${NEPTUNE_BASE_URL}/payments/stk-push`,
    rawBody,
    {
      timeout: UPSTREAM_TIMEOUT_MS,
      headers: {
        ...authHeaders,
        'Idempotency-Key': `order-${orderId}`,
      },
    }
  );

  return data;
}

async function neptunePaymentStatus(paymentId) {
  const rawBody = '';
  const authHeaders = signNeptunePayload(rawBody);

  const { data } = await axios.get(
    `${NEPTUNE_BASE_URL}/payments/${encodeURIComponent(paymentId)}`,
    {
      timeout: UPSTREAM_TIMEOUT_MS,
      headers: authHeaders,
    }
  );

  return data;
}

function handleUpstreamError(res, error, fallbackMessage) {
  if (error.statusCode) {
    return res.status(error.statusCode).json({ error: error.message });
  }
  if (axios.isAxiosError(error)) {
    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return res.status(504).json({ error: 'Payment gateway timed out.' });
    }
    if (error.response) {
      return res
        .status(error.response.status)
        .json(error.response.data ?? { error: 'Payment gateway rejected the request.' });
    }
  }
  return res.status(500).json({ error: fallbackMessage });
}

// Health check route
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

// NeptunePay STK Push Endpoint
app.post('/api/stkpush', async (req, res) => {
  try {
    const { phone, amount, smartcard, orderId } = req.body ?? {};
    const normalizedPhone = normalizeKenyanPhone(phone);
    const numericAmount = Number(amount);
    const cleanSmartcard = sanitizeAlphanumeric(smartcard, 64);
    const resolvedOrderId =
      typeof orderId === 'string' && orderId.trim()
        ? sanitizeAlphanumeric(orderId.trim(), 48)
        : crypto.randomUUID();

    if (!normalizedPhone || !Number.isFinite(numericAmount) || numericAmount <= 0 || !cleanSmartcard) {
      return res.status(400).json({
        error: 'Invalid parameters. Provide a valid phone, positive amount, and smartcard.',
      });
    }

    // Pick only the first 12 characters of the reference and ignore everything after
    const cleanRef = `DStv_${cleanSmartcard}`.slice(0, 12);

    const data = await neptuneStkPush({
      orderId: resolvedOrderId,
      phone: normalizedPhone,
      amount: numericAmount,
      reference: cleanRef,
    });

    return res.status(200).json({
      orderId: resolvedOrderId,
      ...data,
    });
  } catch (error) {
    console.error('Neptune STK Push Error:', error);
    return handleUpstreamError(res, error, 'Failed to process STK push.');
  }
});

// NeptunePay Transaction Status Endpoint
app.post('/api/tstatus', async (req, res) => {
  try {
    const { paymentId } = req.body ?? {};
    const cleanPaymentId = typeof paymentId === 'string' ? paymentId.trim() : '';

    if (!cleanPaymentId) {
      return res.status(400).json({ error: 'Missing required parameter: paymentId' });
    }

    const data = await neptunePaymentStatus(cleanPaymentId);
    return res.status(200).json(data);
  } catch (error) {
    console.error('Neptune Transaction Status Error:', error);
    return handleUpstreamError(res, error, 'Failed to check transaction status.');
  }
});

// NeptunePay Webhook Endpoint
app.post('/api/webhooks/neptune', (req, res) => {
  const event = req.body ?? {};
  console.log('NeptunePay webhook received:', JSON.stringify(event));

  // TODO: Verify webhook signature header against SECRET_KEY and fulfill order on payment.success
  res.status(200).json({ received: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
