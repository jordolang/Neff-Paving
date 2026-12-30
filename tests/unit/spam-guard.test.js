/**
 * Spam screening on /api/send-form. The samples are taken from junk the forms actually
 * received in December 2026, and the real-customer messages must keep getting through.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const handler = require('../../api/send-form.js')
const spam = require('../../api/_lib/spam.js')

function mockRes () {
  const res = { statusCode: null, body: null, headers: {} }
  res.status = (code) => { res.statusCode = code; return res }
  res.json = (payload) => { res.body = payload; return res }
  res.setHeader = (k, v) => { res.headers[k] = v }
  return res
}

const browser = (body, headers = {}) => ({
  method: 'POST',
  headers: { origin: 'https://www.neffpaving.com', ...headers },
  body: { _t: '20000', ...body }
})

const verdict = (body, headers) => spam.check(browser(body, headers), browser(body, headers).body).verdict

describe('spam.check — bots', () => {
  const real = { form: 'contact', name: 'Pat Olsen', email: 'pat@example.com', phone: '740-555-0111', message: 'Need my driveway resealed.' }

  it('lets a real visitor through', () => {
    expect(verdict(real)).toBe('ok')
  })

  it('catches a filled honeypot', () => {
    expect(verdict({ ...real, website: 'http://spam.example' })).toBe('bot')
    expect(verdict({ ...real, _gotcha: 'x' })).toBe('bot')
  })

  it('catches a post from another site or with no origin at all', () => {
    expect(verdict(real, { origin: 'https://evil.example' })).toBe('bot')
    const req = { method: 'POST', headers: {}, body: { ...real, _t: '20000' } }
    expect(spam.check(req, req.body).verdict).toBe('bot')
  })

  it('accepts the old domain, previews and a Referer when Origin is absent', () => {
    expect(verdict(real, { origin: 'https://neffpaving.co' })).toBe('ok')
    expect(verdict(real, { origin: 'https://neff-paving-git-x.vercel.app' })).toBe('ok')
    const req = { method: 'POST', headers: { referer: 'https://www.neffpaving.com/estimate-form' }, body: { ...real, _t: '20000' } }
    expect(spam.check(req, req.body).verdict).toBe('ok')
  })

  it('catches a script that never ran the page', () => {
    const { _t, ...noTimer } = browser(real).body
    expect(spam.check(browser(real), noTimer).verdict).toBe('bot')
  })

  it('only tags, never drops, a single soft sign a real person could trip', () => {
    expect(verdict({ ...real, _t: '800' })).toBe('suspect') // autofill and a quick click
    expect(verdict({ ...real, name: 'CQndHAfkoCljWPXtIljyE' })).toBe('suspect')
    expect(verdict({ ...real, email: 'is.aa.ch.zjlrc.fyj.he.nr.y@gmail.com' })).toBe('suspect')
    expect(verdict({ ...real, email: 'first.middle.last@gmail.com' })).toBe('ok')
  })

  it('drops the December bots, which trip two soft signs at once', () => {
    expect(verdict({ ...real, name: 'CQndHAfkoCljWPXtIljyE', email: 'is.aa.ch.zjlrc.fyj.he.nr.y@gmail.com' })).toBe('bot')
    expect(verdict({ ...real, name: 'nVlmTWvtOpWTdtrnXVjGz', _t: '900' })).toBe('bot')
    // ordinary names and addresses
    expect(spam.looksRandom('McDonald')).toBe(false)
    expect(spam.looksRandom('Christopher')).toBe(false)
    expect(spam.looksRandom('Mary Ellen Smith')).toBe(false)
    expect(spam.dottedGmail('john.q.smith@gmail.com')).toBe(false)
  })
})

describe('spam.check — sales pitches', () => {
  const pitch = (message, name = 'Someone') => verdict({ form: 'contact', name, email: 'a@example.com', message })

  it.each([
    ['business broker', 'Are you interested in Selling your Business? Hi, my name is wayne and I am a Business Broker.'],
    ['phishing document', "Hi Neffpaving, We'd like a quote. I've sent you a document setting out our requirements in detail. click here Please review it."],
    ['federal contracts', 'Hello, this is American Strategic Team, a prime contractor for federal contracts. We are building our network in Ohio.'],
    ['ad agency', "Hi, Riley here. I'm not looking for a quote, just a quick question: do you have room for more jobs in the new year? I run Facebook and Instagram ads for trades businesses."],
    ['video ads', 'Hi, when did you last post a video? Enter your website and you get three short video ads: https://sxamedia.com/x'],
    ['web design', "We built a couple of website examples. https://arcsable.com/demo/x We're also running a Holiday Special with 25% off."],
    ['facebook ad', "Hi, I've drafted a Facebook ad that could bring Neff Paving more jobs. Can I send it over?"],
  ])('flags the %s pitch', (_, message) => {
    expect(pitch(message)).toBe('suspect')
  })

  it.each([
    'Can you give me a quote to reseal my driveway? About 1,200 sq ft.',
    'Our church parking lot needs patching and new lines before spring. Please call.',
    'Quick question, do you do concrete sidewalks too?',
    'I manage 3 commercial lots in Zanesville and need pricing for sealcoating, see the photos on our site www.example-properties.com',
  ])('lets a real customer through: %s', (message) => {
    expect(pitch(message)).toBe('ok')
  })
})

describe('/api/send-form spam handling', () => {
  beforeEach(() => {
    process.env.RESEND_API_KEY = 're_test_key'
    process.env.MOBILE_API_URL = 'https://api.example.test/api/v1'
    process.env.WEBSITE_FORM_SECRET = 'shh'
    spam._resetRateLimit()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ id: 'email_1' }), text: async () => '' }))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete process.env.RESEND_API_KEY
    delete process.env.MOBILE_API_URL
    delete process.env.WEBSITE_FORM_SECRET
  })

  it('drops a bot without emailing or touching the app, and tells it it worked', async () => {
    const res = mockRes()
    await handler(browser({ form: 'estimate', name: 'AjFxZLqUKXMluhgh', phone: '4583459021', email: 'frq7.2.m.g.5.l.i.ndse.yba.i.l.ey@gmail.com' }), res)
    expect(res.statusCode).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(global.fetch).not.toHaveBeenCalled()
  })

  it('emails a likely pitch tagged, and keeps it out of the app', async () => {
    const res = mockRes()
    await handler(browser({ form: 'contact', name: 'Wayne Broker', email: 'w@example.com', message: 'Interested in selling your business? I am a business broker.' }), res)
    expect(res.statusCode).toBe(200)
    expect(global.fetch).toHaveBeenCalledTimes(1)
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body)
    expect(payload.subject).toMatch(/^\[Likely spam\] /)
    expect(res.body.app).toBe(false)
  })

  it('never puts the guard fields in the email', async () => {
    const res = mockRes()
    await handler(browser({ form: 'contact', name: 'Pat Olsen', email: 'p@example.com', message: 'Hi', website: '' }), res)
    const payload = JSON.parse(global.fetch.mock.calls[0][1].body)
    expect(payload.subject).not.toContain('Likely spam')
    expect(payload.text).not.toMatch(/Website|20000/)
  })

  it('stops one visitor flooding the form, with an honest failure', async () => {
    const ip = { 'x-forwarded-for': '203.0.113.7' }
    const codes = []
    for (let i = 0; i < 7; i++) {
      const res = mockRes()
      await handler(browser({ form: 'contact', name: 'Pat Olsen', email: 'p@example.com', message: `Hi ${i}` }, ip), res)
      codes.push(res.statusCode)
    }
    expect(codes.slice(0, 5)).toEqual([200, 200, 200, 200, 200])
    expect(codes.slice(5)).toEqual([429, 429])
  })
})
