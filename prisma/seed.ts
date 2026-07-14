import { ExecutionMode, PrismaClient, WorkflowStatus } from '@prisma/client';

const prisma = new PrismaClient();

const customerSupport = {
  nodes: [
    {
      id: 'n1',
      type: 'webhook',
      label: 'New Support Ticket',
      position: { x: 100, y: 100 },
      data: { path: 'support-ticket' },
    },
    {
      id: 'n2',
      type: 'ai',
      label: 'AI Categorize',
      position: { x: 100, y: 250 },
      data: {
        provider: 'openai',
        prompt: 'Classify this support issue into Billing, Technical, or General: {{body}}',
        outputKey: 'category',
      },
    },
    {
      id: 'n3',
      type: 'condition',
      label: 'Assign Department',
      position: { x: 100, y: 400 },
      data: { field: 'category', operator: 'equals', value: 'Billing' },
    },
    {
      id: 'n4',
      type: 'slack',
      label: 'Notify Slack',
      position: { x: 100, y: 550 },
      data: {
        channel: '#support',
        message: 'New {{category}} ticket from {{name}}: {{body}}',
      },
    },
  ],
  connections: [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
    { from: 'n3', to: 'n4', output: 'true' },
  ],
};

const ecommerce = {
  nodes: [
    {
      id: 'n1',
      type: 'webhook',
      label: 'New Order',
      position: { x: 100, y: 100 },
      data: { path: 'new-order' },
    },
    {
      id: 'n2',
      type: 'http',
      label: 'Check Inventory',
      position: { x: 100, y: 250 },
      data: {
        url: 'https://jsonplaceholder.typicode.com/posts/1',
        method: 'GET',
      },
    },
    {
      id: 'n3',
      type: 'email',
      label: 'Send Customer Email',
      position: { x: 100, y: 400 },
      data: {
        to: '{{email}}',
        subject: 'Order {{orderId}} confirmed',
        body: 'Hi {{customerName}}, your order of ${{total}} is confirmed.',
      },
    },
  ],
  connections: [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
  ],
};

const aiContent = {
  nodes: [
    {
      id: 'n1',
      type: 'webhook',
      label: 'Topic',
      position: { x: 100, y: 100 },
      data: { path: 'content-topic' },
    },
    {
      id: 'n2',
      type: 'ai',
      label: 'AI Generate Blog',
      position: { x: 100, y: 250 },
      data: {
        provider: 'openai',
        prompt: 'Write a short blog post about: {{topic}}',
        outputKey: 'blog',
      },
    },
    {
      id: 'n3',
      type: 'slack',
      label: 'Publish Notification',
      position: { x: 100, y: 400 },
      data: { message: 'Blog published on topic: {{topic}}' },
    },
  ],
  connections: [
    { from: 'n1', to: 'n2' },
    { from: 'n2', to: 'n3' },
  ],
};

const n8nCustomerSupport = {
  nodes: [
    {
      id: 'n1',
      type: 'webhook',
      label: 'New Support Ticket',
      position: { x: 100, y: 100 },
      data: { path: 'support-ticket' },
    },
    {
      id: 'n2',
      type: 'n8n',
      label: 'n8n Customer Support',
      position: { x: 100, y: 300 },
      data: { webhookPath: 'support-ticket' },
    },
  ],
  connections: [{ from: 'n1', to: 'n2' }],
};

async function main() {
  console.log('Seeding database...');

  await prisma.nodeExecutionLog.deleteMany();
  await prisma.execution.deleteMany();
  await prisma.trigger.deleteMany();
  await prisma.schedule.deleteMany();
  await prisma.workflow.deleteMany();

  const workflows = [
    {
      name: 'Customer Support - Ticket Router',
      description: 'LOCAL engine: AI → condition → Slack',
      definition: customerSupport,
      executionMode: ExecutionMode.LOCAL,
      path: 'support-ticket',
    },
    {
      name: 'E-commerce - Order Pipeline',
      description: 'HYBRID engine: HTTP → email',
      definition: ecommerce,
      executionMode: ExecutionMode.HYBRID,
      path: 'new-order',
    },
    {
      name: 'AI Content - Blog Pipeline',
      description: 'HYBRID engine: AI generate → Slack',
      definition: aiContent,
      executionMode: ExecutionMode.HYBRID,
      path: 'content-topic',
    },
    {
      name: 'Customer Support via n8n',
      description: 'N8N engine: delegates to n8n webhook',
      definition: n8nCustomerSupport,
      executionMode: ExecutionMode.N8N,
      path: 'support-ticket-n8n',
      n8nPath: 'support-ticket',
    },
  ];

  for (const wf of workflows) {
    const created = await prisma.workflow.create({
      data: {
        name: wf.name,
        description: wf.description,
        status: WorkflowStatus.ACTIVE,
        active: true,
        executionMode: wf.executionMode,
        definition: wf.definition,
        n8nWebhookPath: ('n8nPath' in wf ? wf.n8nPath : wf.path) as string,
      },
    });

    await prisma.trigger.create({
      data: {
        workflowId: created.id,
        type: 'webhook',
        path: wf.path,
      },
    });

    console.log(`  ✓ ${wf.name} [${wf.executionMode}] → /api/webhooks/${wf.path}`);
  }

  await prisma.integration.upsert({
    where: { id: '00000000-0000-0000-0000-000000000001' },
    create: {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'n8n Local',
      type: 'N8N',
      config: {
        apiUrl: 'http://localhost:5678/api/v1',
        webhookUrl: 'http://localhost:5678/webhook',
      },
    },
    update: {},
  });

  console.log('\nSeeded 4 workflows. Run npm run n8n:import to load n8n workflows.');
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
