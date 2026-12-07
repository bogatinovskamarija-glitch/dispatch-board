const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const CLICKUP_TOKEN = Deno.env.get('CLICKUP_API_KEY') ?? ''

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: CORS })
  }

  const { searchParams } = new URL(req.url)
  const attachmentUrl = searchParams.get('url')

  if (!attachmentUrl) {
    return new Response(JSON.stringify({ error: 'Missing url param' }), {
      status: 400,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    })
  }

  // Only allow ClickUp attachment/file URLs
  const ALLOWED_HOSTS = [
    'attachments.clickup.com',
    't3.clickup.com',
    't2.clickup.com',
    't1.clickup.com',
    'taskup.com',
    'app-cdn.clickup.com',
  ]
  let parsedHost = ''
  try { parsedHost = new URL(attachmentUrl).hostname } catch { /* invalid url */ }
  if (!ALLOWED_HOSTS.includes(parsedHost)) {
    return new Response(JSON.stringify({ error: 'URL not allowed' }), {
      status: 403,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    })
  }

  const upstream = await fetch(attachmentUrl, {
    headers: { Authorization: CLICKUP_TOKEN },
  })

  if (!upstream.ok) {
    return new Response(JSON.stringify({ error: `ClickUp returned ${upstream.status}` }), {
      status: upstream.status,
      headers: { ...CORS, 'Content-Type': 'application/json' },
    })
  }

  const contentType = upstream.headers.get('content-type') ?? 'application/octet-stream'
  const body = await upstream.arrayBuffer()

  return new Response(body, {
    status: 200,
    headers: {
      ...CORS,
      'Content-Type': contentType,
      'Cache-Control': 'private, max-age=3600',
    },
  })
})
