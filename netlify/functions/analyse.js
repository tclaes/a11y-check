const chromium = require('@sparticuz/chromium');
const puppeteer = require('puppeteer-core');
const fs = require('fs');
const { resolvePublic, startPublicProxy } = require('../lib/public-proxy');

// Read axe-core script once at cold-start
const axeScript = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');

// One deadline for the whole audit. The steps below fit inside it, with room
// left to start the browser and run axe.
const FUNCTION_TIMEOUT_MS = 22000;
const NAV_TIMEOUT_MS = 13000;
const IDLE_TIMEOUT_MS = 3000;

// No CORS headers: the site calls this function from its own origin.
const HEADERS = { 'Content-Type': 'application/json' };

// Seam object: allows tests to replace runAudit without needing to mock puppeteer
const _seam = { runAudit };
exports._seam = _seam;

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, headers: HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  let targetUrl;
  try {
    const body = JSON.parse(event.body || '{}');
    targetUrl = body.url;
    const parsed = new URL(targetUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Only http/https URLs are supported');
    }
  } catch {
    return {
      statusCode: 400,
      headers: HEADERS,
      body: JSON.stringify({ error: 'Invalid URL. Please enter a full URL starting with https://' }),
    };
  }

  // Aborting also stops the browser, so it can't outlive the response.
  const deadline = new AbortController();
  let timer;
  const result = await Promise.race([
    _seam.runAudit(targetUrl, deadline.signal),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        deadline.abort();
        resolve({ timedOut: true });
      }, FUNCTION_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);

  if (result.timedOut) {
    console.error('Audit failed: deadline exceeded');
    return {
      statusCode: 504,
      headers: HEADERS,
      body: JSON.stringify({ error: 'The page took too long to load. Try a simpler URL or check the site is publicly accessible.' }),
    };
  }

  if (result.error) {
    return { statusCode: result.statusCode || 502, headers: HEADERS, body: JSON.stringify({ error: result.error }) };
  }

  return { statusCode: 200, headers: HEADERS, body: JSON.stringify(result) };
};

async function runAudit(url, signal) {
  let browser;
  let proxy;
  const stop = () => {
    browser?.process()?.kill('SIGKILL');
    proxy?.close();
  };
  signal?.addEventListener('abort', stop);

  try {
    // Fail early with a clear message. The proxy repeats this check for every
    // connection the page makes.
    await resolvePublic(new URL(url).hostname);
    signal?.throwIfAborted();

    proxy = await startPublicProxy();
    const executablePath = await chromium.executablePath();
    signal?.throwIfAborted();

    browser = await puppeteer.launch({
      args: [
        ...chromium.args,
        `--proxy-server=${proxy.url}`,
        '--proxy-bypass-list=<-loopback>', // send localhost through the proxy too
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      ],
      defaultViewport: chromium.defaultViewport,
      executablePath,
      headless: chromium.headless,
    });
    signal?.throwIfAborted();

    const page = await browser.newPage();

    // Set a realistic user agent to avoid basic bot blocking
    await page.setUserAgent(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );

    // Block images, media and fonts to speed up load; keep stylesheets
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (['image', 'media', 'font'].includes(req.resourceType())) {
        req.abort();
      } else {
        req.continue();
      }
    });

    page.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);

    await page.goto(url, { waitUntil: 'load' });
    // Give late content a moment. Pages with persistent connections never go
    // idle, so carry on when this times out.
    await page
      .waitForNetworkIdle({ idleTime: 500, concurrency: 2, timeout: IDLE_TIMEOUT_MS })
      .catch(() => {});

    await page.evaluate(axeScript);

    const results = await page.evaluate(() =>
      axe.run(document, {
        runOnly: {
          type: 'tag',
          values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
        },
        resultTypes: ['violations', 'incomplete', 'passes'],
      })
    );

    return {
      url,
      testedAt: new Date().toISOString(),
      violations: results.violations.map(shapeRule),
      incomplete: results.incomplete.map(shapeRule),
      passCount: results.passes.length,
    };
  } catch (err) {
    const cause = proxyFailure(err, proxy) || err;
    if (!signal?.aborted) console.error(`Audit failed: ${describeForLog(cause)}`);
    return {
      error: formatError(cause),
      ...(cause.code === 'ERR_PRIVATE_ADDRESS' && { statusCode: 400 }),
    };
  } finally {
    signal?.removeEventListener('abort', stop);
    if (signal?.aborted) stop();
    else await browser?.close().catch(stop);
    proxy?.close();
  }
}

// The browser only knows that the proxy refused a connection. Look up why.
function proxyFailure(err, proxy) {
  if (!/ERR_TUNNEL_CONNECTION_FAILED|ERR_EMPTY_RESPONSE/.test(err?.message)) return null;
  const code = proxy?.lastFailure;
  return code ? Object.assign(new Error(code), { code }) : null;
}

// Audited URLs are never stored, so keep them out of the logs as well.
function describeForLog(err) {
  const text = `${err?.name || 'Error'}: ${err?.message || err}`;
  return text
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, '[url]')
    .replace(/\b(getaddrinfo|connect) (\S+) \S+/g, '$1 $2 [host]');
}

function shapeRule(rule) {
  return {
    id: rule.id,
    impact: rule.impact,
    description: rule.description,
    helpUrl: rule.helpUrl,
    nodes: rule.nodes.map((n) => ({
      html: n.html,
      failureSummary: n.failureSummary,
      target: n.target,
    })),
  };
}

function formatError(err) {
  const msg = err?.message || String(err);
  if (msg.includes('ERR_PRIVATE_ADDRESS')) return 'That address is private or internal. Only public websites can be audited.';
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND|EAI_AGAIN/.test(msg)) return 'Could not reach that URL. Check the address and try again.';
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED/.test(msg)) return 'Connection refused. The site may be down or blocking automated requests.';
  if (msg.includes('ERR_CERT') || msg.includes('ERR_SSL')) return 'SSL certificate error on the target site.';
  if (msg.includes('Navigation timeout') || msg.includes('TimeoutError')) return 'Page load timed out. The site may be too slow or blocking headless browsers.';
  return 'Could not audit the page. The site may be unreachable or blocking automated access.';
}

// Exported for unit testing only
exports._shapeRule = shapeRule;
exports._formatError = formatError;
exports._describeForLog = describeForLog;
