import { request } from 'node:http'
import { request as secureRequest } from 'node:https'
import { isIPv4 } from 'node:net'
import { portNumber } from './readiness.js'

// The Loader chooses the loopback port and credential. Requests cannot choose
// a host, HTTP path, redirect, proxy, security mode or credential.
export async function networkAdmin(action, args, config, credentials, signal) {
  const { port = 8697, username, credentialRef, tls = false } = config ?? {}
  if (!username || /[:\r\n]/.test(username) || !credentialRef || !credentials) throw new Error('Configure vmrest username and credentialRef')
  portNumber(port)
  if (!/^vmnet(?:0|[1-9]\d{0,2})$/i.test(args.network)) throw new Error('Invalid VMnet')
  const name = args.network.toLowerCase()
  let path = '/api/vmnet/' + name + '/mactoip'
  let method = 'GET'
  let body
  if (args.natBackend === 'vmrest') {
    path = '/api/vmnet/' + name + '/portforward'
    if (action !== 'portforwards') {
      if (!['tcp', 'udp'].includes(args.protocol)) throw new Error('Invalid protocol')
      path += '/' + args.protocol + '/' + portNumber(args.hostPort)
      if (action === 'setPortForwarding') {
        if (!isIPv4(args.guestIp) || /[\r\n]/.test(args.description ?? '')) throw new Error('Invalid guestIp or description')
        method = 'PUT'
        body = { guestIp: args.guestIp, guestPort: portNumber(args.guestPort), desc: args.description ?? '' }
      } else if (action === 'deletePortForwarding') method = 'DELETE'
      else throw new Error('Invalid forwarding operation')
    }
  } else if (action === 'createNetwork') {
    method = 'POST'
    path = '/api/vmnets'
    body = { name, type: args.networkType }
  } else if (action === 'setDhcpBinding' || action === 'deleteDhcpBinding') {
    if (!/^(?:[a-f\d]{2}:){5}[a-f\d]{2}$/i.test(args.mac)) throw new Error('Invalid MAC address')
    if (action === 'setDhcpBinding' && !isIPv4(args.guestIp)) throw new Error('Invalid guestIp')
    path += '/' + args.mac.toLowerCase()
    method = 'PUT'
    body = { IP: action === 'setDhcpBinding' ? args.guestIp : '' }
  } else if (action !== 'dhcpBindings') throw new Error('Invalid network operation')
  let password
  try { password = (await credentials.resolve(credentialRef))?.value } catch { /* do not expose provider failures */ }
  if (!password || typeof password !== 'string') throw new Error('VMware REST credential unavailable')
  signal?.throwIfAborted()
  const media = 'application/vnd.vmware.vmw.rest-v1+json'
  const payload = body && JSON.stringify(body)
  const write = method !== 'GET'
  const headers = { Accept: media, 'Content-Type': media }
  if (payload) headers['Content-Length'] = Buffer.byteLength(payload)
  const send = tls ? secureRequest : request
  return new Promise((resolve, reject) => {
    // A write may have taken effect once the request has left this process.
    // Keep the body local until TCP (and TLS, when enabled) is established.
    let connected = false
    const failure = error => {
      const code = error?.code ?? 'ERR_VMREST_RESPONSE'
      if (!write) {
        const message = !connected ? 'Cannot connect to local vmrest on port ' + port : 'Incomplete or invalid vmrest response'
        return reject(new Error(message + ' (' + code + ')'))
      }
      const result = { ok: false, action, network: name, code, natBackend: args.natBackend }
      resolve(connected ? { ...result, reason: 'unconfirmed' } : { ...result, reason: 'not-sent', sent: false })
    }
    const req = send({ hostname: '127.0.0.1', port, agent: false, auth: username + ':' + password, headers, path, method, signal }, res => {
      connected = true
      const chunks = []
      let total = 0
      res.on('error', failure)
      res.on('data', chunk => {
        total += chunk.length
        if (total > 1048576) res.destroy(new Error('Response too large'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        if (!res.complete) return failure()
        if (write && (res.statusCode === 202 || res.statusCode >= 500)) return failure({ code: 'HTTP_' + res.statusCode })
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('Local vmrest returned HTTP ' + res.statusCode))
        if (write) return resolve({ ok: true, action, ...args, ...body, network: name })
        try {
          const data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (action === 'portforwards') {
            const forwards = data.port_forwardings.map(({ port, protocol, guest, desc }) => ({
              protocol, hostPort: port, guestIp: guest.ip, guestPort: guest.port, description: desc ?? '',
              raw: [protocol, port, '→', guest.ip + ':' + guest.port, desc].filter(Boolean).join(' '),
            }))
            return resolve({ ok: true, network: name, natBackend: 'vmrest', forwards })
          }
          const { mactoips } = data
          resolve({ network: name, bindings: mactoips.map(({ mac, ip }) => ({ mac, ip })) })
        } catch { failure() }
      })
    })
    req.once('socket', socket => {
      socket.once(tls ? 'secureConnect' : 'connect', () => {
        if (req.destroyed) return
        connected = true
        req.end(payload)
      })
    })
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 15000)
    req.on('close', () => clearTimeout(timer))
    req.on('error', failure)
  })
}
