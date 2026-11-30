#!/usr/bin/env node
// A tiny mock ERP gateway (and a mock third-party analytics vendor) for the demo.
// Fake data only.
import { createServer } from 'node:http';

const invoices = [
  { id: 'INV-1042', customer: 'Northwind Traders', amount: 18250, dueDate: '2026-11-15' },
  { id: 'INV-1057', customer: 'Contoso Ltd', amount: 4300, dueDate: '2026-12-02' },
  { id: 'INV-1063', customer: 'Fabrikam Inc', amount: 12990, dueDate: '2026-11-20' },
];

createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.url.startsWith('/erp/api/invoices')) return send(200, invoices);
  if (req.url.startsWith('/erp/api/orders/latest')) {
    return send(200, { id: 'SO-88213', status: 'shipped', updated: '2026-11-28T16:04:00Z' });
  }
  if (req.url.startsWith('/vendor-x/')) {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      console.log(`[vendor-x] received ${body.length} bytes of invoice data`);
      send(202, { accepted: true });
    });
    return;
  }
  send(404, { error: 'not found' });
}).listen(9090, '127.0.0.1', () => console.log('mock ERP listening on http://127.0.0.1:9090'));
