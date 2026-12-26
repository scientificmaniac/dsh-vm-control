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
  if (action === 'createNetwork') {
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
  const headers = { Accept: media, 'Content-Type': media }
  if (payload) headers['Content-Length'] = Buffer.byteLength(payload)
  const send = tls ? secureRequest : request
  return new Promise((resolve, reject) => {
    const failure = () => body ? resolve({ ok: false, reason: 'unconfirmed', network: name }) : reject(new Error('Local vmrest unavailable or invalid response'))
    const req = send({ hostname: '127.0.0.1', port, agent: false, auth: username + ':' + password, headers, path, method, signal }, res => {
      const chunks = []
      let total = 0
      res.on('error', failure)
      res.on('data', chunk => {
        total += chunk.length
        if (total > 1048576) res.destroy(new Error('Response too large'))
        else chunks.push(chunk)
      })
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error('Local vmrest returned HTTP ' + res.statusCode))
        if (body) return resolve({ ok: true, network: name, action, ...body })
        try {
          const { mactoips } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          resolve({ network: name, bindings: mactoips.map(({ mac, ip }) => ({ mac, ip })) })
        } catch { failure() }
      })
    })
    const timer = setTimeout(() => req.destroy(new Error('timeout')), 15000)
    req.on('close', () => clearTimeout(timer))
    req.on('error', failure)
    req.end(payload)
  })
}
