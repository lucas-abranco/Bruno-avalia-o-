import express from 'express';
import morgan from 'morgan';
import fetch from 'node-fetch';
// Importamos o Prisma Client
import { PrismaClient } from '@prisma/client';
import { createChannel } from './amqp.js';
import { ROUTING_KEYS } from '../common/events.js'; // Alterado para import ES

// Instanciamos o Prisma Client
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

// Removemos o Map em memória para pedidos
// const orders = new Map();
// Mantemos o cache de usuários (não persistente)
const userCache = new Map();

let amqp = null;
(async () => {
  try {
    amqp = await createChannel(RABBITMQ_URL, EXCHANGE);
    console.log('[orders] AMQP connected');

    await amqp.ch.assertQueue(QUEUE, { durable: true });
    await amqp.ch.bindQueue(QUEUE, EXCHANGE, ROUTING_KEY_USER_CREATED);

    amqp.ch.consume(QUEUE, msg => {
      if (!msg) return;
      try {
        const user = JSON.parse(msg.content.toString());
        userCache.set(user.id, user);
        console.log('[orders] consumed event user.created -> cached', user.id);
        amqp.ch.ack(msg);
      } catch (err) {
        console.error('[orders] consume error:', err.message);
        amqp.ch.nack(msg, false, false); // Mantém descarte simples por enquanto
      }
    });
  } catch (err) {
    console.error('[orders] AMQP connection failed:', err.message);
  }
})();

app.get('/health', (req, res) => res.json({ ok: true, service: 'orders' }));

// Rota GET / - Listar pedidos (agora busca no banco)
app.get('/', async (req, res) => {
  try {
    const ordersList = await prisma.order.findMany({
      orderBy: { createdAt: 'desc' }
    });
    // Converte itemsJson de volta para array para o cliente
    const ordersWithItems = ordersList.map(order => ({
      ...order,
      items: JSON.parse(order.itemsJson)
    }));
    res.json(ordersWithItems);
  } catch (error) {
    console.error('[orders] Error fetching orders:', error);
    res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

async function fetchWithTimeout(url, ms) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), ms);
  try {
    const res = await fetch(url, { signal: controller.signal });
    return res;
  } finally {
    clearTimeout(id);
  }
}

// Rota POST / - Criar pedido (agora salva no banco)
app.post('/', async (req, res) => {
  const { userId, items, total } = req.body || {};
  if (!userId || !Array.isArray(items) || typeof total !== 'number') {
    return res.status(400).json({ error: 'userId, items[], total<number> são obrigatórios' });
  }

  // 1) Validação síncrona (HTTP) no Users Service (mantida igual)
  let userExists = false;
  try {
    const resp = await fetchWithTimeout(`${USERS_BASE_URL}/${userId}`, HTTP_TIMEOUT_MS);
    if (resp.ok) {
        userExists = true;
    } else if (resp.status !== 404) { // Se não for 404, é um erro inesperado
        return res.status(resp.status).json({ error: `Erro ao validar usuário: ${resp.statusText}` });
    }
    // Se for 404, continua para tentar o cache
  } catch (err) {
    console.warn('[orders] users-service timeout/failure, tentando cache...', err.message);
    // Se fetch falhar, tenta o cache
  }

  // Fallback: usar cache se a chamada falhou ou retornou 404
  if (!userExists) {
      if (userCache.has(userId)) {
          console.log(`[orders] User ${userId} found in cache after service check failed/not found.`);
          userExists = true;
      } else {
          return res.status(400).json({ error: 'Usuário inválido ou não encontrado (serviço indisponível e cache vazio)' });
      }
  }


  // 2) Cria o pedido no banco de dados
  try {
    const order = await prisma.order.create({
      data: {
        userId,
        // Armazena os itens como string JSON
        itemsJson: JSON.stringify(items),
        total,
        status: 'created' // Status inicial
      }
    });

    // Converte itemsJson de volta para array para retornar ao cliente e publicar evento
    const orderResponse = {
        ...order,
        items: JSON.parse(order.itemsJson)
    };

    // (Opcional) publicar evento order.created (mantido igual)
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


// Função para encerrar a conexão com o banco de dados corretamente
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

// Ouvir sinais de encerramento
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);


app.listen(PORT, () => {
  console.log(`[orders] listening on http://localhost:${PORT}`);
  console.log(`[orders] users base url: ${USERS_BASE_URL}`);
});