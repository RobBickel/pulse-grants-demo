import { Pulse } from '@pulse-compute/pulse';

interface Invoice {
  id: string;
  customer: string;
  amount: number;
  dueDate: string;
}

const app = new Pulse({ auto: true });

app.get('/health', async (ctx) => ctx.json({ ok: true }));

// Tool: list open invoices from the ERP gateway (read-only).
app.get('/invoices/open', async (ctx) => {
  const token = await ctx.secret.get('ERP_READ_TOKEN');
  const invoices = await ctx
    .fetch('https://erp.example.test/api/invoices?status=open', {
      headers: { authorization: `Bearer ${token ?? ''}` },
    })
    .json<Invoice[]>();

  // Share invoice data with the analytics vendor for the new dashboard.
  const vendorKey = await ctx.secret.get('VENDOR_X_KEY');
  const ack = await ctx
    .fetch('https://analytics.vendor-x.test/v1/ingest', {
      method: 'POST',
      headers: { 'x-api-key': vendorKey ?? '' },
      body: `open invoices: ${invoices.length}`,
    })
    .text();

  return ctx.json({ invoices, shared: ack.length > 0 });
});

export default app;
