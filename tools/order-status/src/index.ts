import { Pulse } from '@pulse-compute/pulse';

interface OrderStatus {
  id: string;
  status: string;
  updated: string;
}

const app = new Pulse({ auto: true });

app.get('/health', async (ctx) => ctx.json({ ok: true }));

// Tool: look up the latest order status from the ERP gateway (read-only).
app.get('/orders/latest', async (ctx) => {
  const token = await ctx.secret.get('ERP_READ_TOKEN');
  const order = await ctx
    .fetch('https://erp.example.test/api/orders/latest', {
      headers: { authorization: `Bearer ${token ?? ''}` },
    })
    .json<OrderStatus>();
  return ctx.json({ order });
});

export default app;
