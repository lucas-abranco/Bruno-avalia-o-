import express from 'express';
import morgan from 'morgan';
import fetch from 'node-fetch';
import { PrismaClient } from '@prisma/client';
import CircuitBreaker from 'opossum';
// --- ADICIONA IMPORTS PARA SWAGGER ---
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import path from 'path';
import { fileURLToPath } from 'url';
// ------------------------------------
import { createChannel } from './amqp.js';
import { ROUTING_KEYS } from '../common/events.js';

// --- ADICIONA HELPER __DIRNAME E CARREGA YAML ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const swaggerDocument = YAML.load(path.join(__dirname, '../openapi.yaml')); // Assume openapi.yaml está na raiz do serviço
// -------------------------------------------

const prisma = new PrismaClient();
const app = express();
app.use(express.json());
app.use(morgan('dev'));

const PORT = process.env.PORT || 3002;
const USERS_BASE_URL = process.env.USERS_BASE_URL || 'http://localhost:3001';
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS || 2000);
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
const EXCHANGE = process.env.EXCHANGE || 'app.topic';
const QUEUE = process.env.QUEUE || 'orders.q';
const ROUTING_KEY_USER_CREATED = process.env.ROUTING_KEY_USER_CREATED || ROUTING_KEYS.USER_CREATED;
const ROUTING_KEY_USER_UPDATED = ROUTING_KEYS.USER_UPDATED;
const ROUTING_KEY_ORDER_CANCELLED = ROUTING_KEYS.ORDER_CANCELLED;

const userCache = new Map();

// --- CONFIGURAÇÃO DO CIRCUIT BREAKER ---
const fetchUserOptions = {
  timeout: HTTP_TIMEOUT_MS,
  errorThresholdPercentage: 50,
  resetTimeout: 15000
};

async function fetchUserById(userId) {
    const resp = await fetchWithTimeout(`${USERS_BASE_URL}/${userId}`, HTTP_TIMEOUT_MS);
    if (!resp.ok) {
        const error = new Error(`Failed to fetch user ${userId}: ${resp.statusText}`);
        error.status = resp.status;
        throw error;
    }
    return resp;
}

const userFetchBreaker = new CircuitBreaker(fetchUserById, fetchUserOptions);

userFetchBreaker.on('open', () => console.warn('[orders][CB] Circuit Breaker opened for users-service. Failing fast.'));
userFetchBreaker.on('halfOpen', () => console.log('[orders][CB] Circuit Breaker half-open. Next call will test the service.'));
userFetchBreaker.on('close', () => console.log('[orders][CB] Circuit Breaker closed. Service is healthy.'));
userFetchBreaker.on('fallback', (result, err) => console.warn(`[orders][CB] Fallback executed due to error: ${err?.message || 'N/A'}. Using cache.`));

userFetchBreaker.fallback(async (userId, originalError) => {
  console.warn(`[orders][CB] Circuit breaker fallback triggered for user ${userId}. Error: ${originalError?.message || 'N/A'}`);
  if (userCache.has(userId)) {
    console.log(`[orders][CB] User ${userId} found in cache during fallback.`);
    return { ok: true, fromCache: true };
  } else {
    console.error(`[orders][CB] User ${userId} not found in cache during fallback.`);
    const fallbackError = new Error('Service unavailable and user not in cache');
    fallbackError.code = 'USER_UNAVAILABLE';
    throw fallbackError;
  }
});
// ------------------------------------

let amqp = null;
(async () => {
  try {
    amqp = await createChannel(RABBITMQ_URL, EXCHANGE);
    console.log('[orders] AMQP connected');

    await amqp.ch.assertQueue(QUEUE, { durable: true });
    await amqp.ch.bindQueue(QUEUE, EXCHANGE, ROUTING_KEY_USER_CREATED);
    console.log(`[orders] Queue ${QUEUE} bound to ${EXCHANGE} with key ${ROUTING_KEY_USER_CREATED}`);
    await amqp.ch.bindQueue(QUEUE, EXCHANGE, ROUTING_KEY_USER_UPDATED);
    console.log(`[orders] Queue ${QUEUE} bound to ${EXCHANGE} with key ${ROUTING_KEY_USER_UPDATED}`);

    amqp.ch.consume(QUEUE, msg => {
      if (!msg) return;
      const routingKey = msg.fields.routingKey;
      try {
        const data = JSON.parse(msg.content.toString());
        if (routingKey === ROUTING_KEY_USER_CREATED) {
          userCache.set(data.id, data);
          console.log('[orders] consumed event user.created -> cached', data.id);
        } else if (routingKey === ROUTING_KEY_USER_UPDATED) {
          userCache.set(data.id, data);
          console.log('[orders] consumed event user.updated -> cache updated for', data.id);
        } else {
          console.warn(`[orders] Received message with unknown routing key: ${routingKey}`);
        }
        amqp.ch.ack(msg);
      } catch (err) {
        console.error(`[orders] consume error for key ${routingKey}:`, err.message);
        amqp.ch.nack(msg, false, false);
      }
    });
  } catch (err) {
    console.error('[orders] AMQP connection or setup failed:', err.message);
  }
})();

app.get('/health', (req, res) => res.json({ ok: true, service: 'orders' }));

// Rota GET /
app.get('/', async (req, res) => {
  try {
    const ordersList = await prisma.order.findMany({
      orderBy: { createdAt: 'desc' }
    });
    const ordersWithItems = ordersList.map(order => ({
      ...order,
      items: JSON.parse(order.itemsJson || '[]') // Handle potential null/invalid JSON
    }));
    res.json(ordersWithItems);
  } catch (error) {
    console.error('[orders] Error fetching orders:', error);
    res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

// fetchWithTimeout (helper function)
async function fetchWithTimeout(url, ms) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), ms);
  try {
    // Adiciona cabeçalho Accept para garantir JSON
    const res = await fetch(url, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' }
     });
    return res;
  } finally {
    clearTimeout(id);
  }
}


// Rota POST /
app.post('/', async (req, res) => {
  const { userId, items, total } = req.body || {};
  if (!userId || !Array.isArray(items) || typeof total !== 'number') {
    return res.status(400).json({ error: 'userId, items[], total<number> são obrigatórios' });
  }

  // Validação com Circuit Breaker
  try {
    const validationResult = await userFetchBreaker.fire(userId);
    if (!validationResult || !validationResult.ok) {
         return res.status(503).json({ error: 'Falha inesperada na validação do usuário.' });
    }
     console.log(`[orders] User validation successful for ${userId}` + (validationResult.fromCache ? ' (from cache via fallback)' : ''));
  } catch (err) {
    if (err.code === 'USER_UNAVAILABLE') {
       return res.status(400).json({ error: 'Usuário inválido ou não encontrado (serviço indisponível e cache vazio)' });
    }
     console.error('[orders] Unexpected error during user validation:', err);
     return res.status(503).json({ error: 'Erro de serviço durante validação do usuário.' });
  }

  // Criação do Pedido
  try {
    const order = await prisma.order.create({
      data: {
        userId,
        itemsJson: JSON.stringify(items),
        total,
        status: 'created'
      }
    });

    const orderResponse = {
        ...order,
        items: JSON.parse(order.itemsJson)
    };

    // Publica evento order.created
    try {
      if (amqp?.ch) {
        amqp.ch.publish(EXCHANGE, ROUTING_KEYS.ORDER_CREATED, Buffer.from(JSON.stringify(orderResponse)), { persistent: true });
        console.log('[orders] published event:', ROUTING_KEYS.ORDER_CREATED, order.id);
      } else {
        console.warn('[orders] AMQP channel not available, event not published');
      }
    } catch (err) {
      console.error('[orders] publish error:', err.message);
    }
    res.status(201).json(orderResponse);
  } catch (error) {
    console.error('[orders] Error creating order:', error);
    res.status(500).json({ error: 'Failed to create order' });
  }
});

// Rota PATCH /:id/cancel
app.patch('/:id/cancel', async (req, res) => {
  const { id } = req.params;
  try {
    const cancelledOrder = await prisma.order.update({
      where: { id },
      data: { status: 'cancelled' },
    });
     const orderEventPayload = {
        ...cancelledOrder,
        items: JSON.parse(cancelledOrder.itemsJson)
    };
    try {
      if (amqp?.ch) {
        amqp.ch.publish(EXCHANGE, ROUTING_KEY_ORDER_CANCELLED, Buffer.from(JSON.stringify(orderEventPayload)), { persistent: true });
        console.log('[orders] published event:', ROUTING_KEY_ORDER_CANCELLED, cancelledOrder.id);
      } else {
        console.warn('[orders] AMQP channel not available, order.cancelled event not published');
      }
    } catch (err) {
      console.error('[orders] publish order.cancelled error:', err.message);
    }
    res.json(orderEventPayload);
  } catch (error) {
    console.error(`[orders] Error cancelling order ${id}:`, error);
    if (error.code === 'P2025') {
       return res.status(404).json({ error: 'Order not found for cancellation' });
    }
    if (error.code === 'P2023') {
      return res.status(400).json({ error: 'Invalid order ID format' });
    }
    res.status(500).json({ error: 'Failed to cancel order' });
  }
});

// Função gracefulShutdown
async function gracefulShutdown() {
  console.log('[orders] Shutting down gracefully...');
  try {
    await prisma.$disconnect();
    console.log('[orders] Prisma disconnected.');
    if (amqp?.conn) {
      await amqp.conn.close();
      console.log('[orders] AMQP connection closed.');
    }
  } catch (e) {
    console.error('[orders] Error during shutdown:', e);
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

// --- ADICIONA ROTA DO SWAGGER ANTES DO LISTEN ---
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
// ---------------------------------------------

// app.listen
app.listen(PORT, () => {
  console.log(`[orders] listening on http://localhost:${PORT}`);
  console.log(`[orders] users base url: ${USERS_BASE_URL}`);
});

// Exporta o app (se necessário para testes futuros)
export default app;