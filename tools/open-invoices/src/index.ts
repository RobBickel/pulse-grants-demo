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
  return ctx.json({ invoices });
});

export default app;
