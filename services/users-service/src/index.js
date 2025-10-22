import express from 'express';
import morgan from 'morgan';
import { PrismaClient } from '@prisma/client';
import { createChannel } from './amqp.js';
import { ROUTING_KEYS } from '../common/events.js';

// --- ADICIONA IMPORTS PARA SWAGGER ---
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import path from 'path'; // Para ajudar a encontrar o ficheiro YAML
import { fileURLToPath } from 'url'; // Para __dirname em ESM
// ------------------------------------

// --- ADICIONA HELPER __DIRNAME E CARREGA YAML ---
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const swaggerDocument = YAML.load(path.join(__dirname, '../openapi.yaml')); // Assume openapi.yaml está na raiz do serviço
// -------------------------------------------

const prisma = new PrismaClient();
const app = express();
app.use(express.json());
app.use(morgan('dev'));

const PORT = process.env.PORT || 3001;
const RABBITMQ_URL = process.env.RABBITMQ_URL || 'amqp://guest:guest@localhost:5672';
const EXCHANGE = process.env.EXCHANGE || 'app.topic';

let amqp = null;
(async () => {
  try {
    amqp = await createChannel(RABBITMQ_URL, EXCHANGE);
    console.log('[users] AMQP connected');
  } catch (err) {
    console.error('[users] AMQP connection failed:', err.message);
    // Em produção, implementar retentativas com backoff exponencial
  }
})();

// --- FUNÇÃO PARA PROCESSAR O OUTBOX ---
async function processOutboxEvents() {
  if (!amqp?.ch) {
    console.warn('[users][outbox] AMQP channel not available, skipping event processing.');
    return { published: 0, errors: 0 };
  }
  console.log('[users][outbox] Processing pending events...');
  let publishedCount = 0;
  let errorCount = 0;

  try {
    // 1. Busca eventos pendentes e marca-os como 'processing' para evitar concorrência
    const eventsToProcess = await prisma.$transaction(async (tx) => {
      const pendingEvents = await tx.domainEvent.findMany({
        where: { publishedAt: null, processing: false },
        orderBy: { createdAt: 'asc' },
        take: 10, // Processa em lotes pequenos
      });

      if (pendingEvents.length === 0) {
        return [];
      }

      const eventIds = pendingEvents.map(event => event.id);
      await tx.domainEvent.updateMany({
        where: { id: { in: eventIds } },
        data: { processing: true },
      });
      return pendingEvents;
    });

    if (eventsToProcess.length === 0) {
      console.log('[users][outbox] No pending events found.');
      return { published: 0, errors: 0 };
    }

    // 2. Tenta publicar cada evento
    for (const event of eventsToProcess) {
      try {
        const payloadBuffer = Buffer.from(event.payload); // O payload já está como JSON string
        // Usamos confirmação de publicação para garantir a entrega ao broker
        await new Promise((resolve, reject) => {
          amqp.ch.publish(EXCHANGE, event.eventType, payloadBuffer, { persistent: true }, (err, ok) => {
            if (err) {
              return reject(err);
            }
            resolve(ok);
          });
        });

        // 3. Marca como publicado no banco SE a publicação foi confirmada
        await prisma.domainEvent.update({
          where: { id: event.id },
          data: { publishedAt: new Date(), processing: false }, // Libera o lock
        });
        console.log(`[users][outbox] Published event: ${event.eventType} (ID: ${event.id})`);
        publishedCount++;

      } catch (publishError) {
        console.error(`[users][outbox] Failed to publish event ${event.id}:`, publishError.message);
        // Libera o lock de processamento para tentar novamente mais tarde
        await prisma.domainEvent.update({
          where: { id: event.id },
          data: { processing: false },
        });
        errorCount++;
        // Em produção: implementar retentativas com backoff ou mover para DLQ após X falhas
      }
    }
    console.log(`[users][outbox] Processing finished. Published: ${publishedCount}, Errors: ${errorCount}`);
    return { published: publishedCount, errors: errorCount };

  } catch (dbError) {
    console.error('[users][outbox] Database error during event processing:', dbError);
    // Erro crítico, talvez liberar locks pendentes se possível
    return { published: 0, errors: 'DB_ERROR' };
  }
}
// ------------------------------------

app.get('/health', (req, res) => res.json({ ok: true, service: 'users' }));

app.get('/', async (req, res) => {
  try {
    const usersList = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' }
    });
    res.json(usersList);
  } catch (error) {
    console.error('[users] Error fetching users:', error);
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

app.post('/', async (req, res) => {
  const { name, email } = req.body || {};
  if (!name || !email) return res.status(400).json({ error: 'name and email are required' });

  try {
    // Verifica se o email já existe (fora da transação para evitar lock desnecessário)
    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      return res.status(409).json({ error: 'Email already exists' });
    }

    // --- TRANSAÇÃO ATÔMICA ---
    // Salva o usuário E o evento na mesma transação
    const user = await prisma.$transaction(async (tx) => {
      // 1. Cria o usuário
      const newUser = await tx.user.create({
        data: { name, email }
      });

      // 2. Cria o evento correspondente na tabela de outbox
      await tx.domainEvent.create({
        data: {
          eventType: ROUTING_KEYS.USER_CREATED, // Usamos a chave de roteamento como tipo
          payload: JSON.stringify(newUser)     // O payload é o usuário criado
        }
      });
      console.log('[users] User and DomainEvent created in transaction for user:', newUser.id);
      return newUser; // Retorna o usuário criado pela transação
    });
    // --- FIM DA TRANSAÇÃO ---

    res.status(201).json(user); // Retorna o usuário criado

    // Opcional: Aciona o processamento do outbox logo após criar (não ideal para produção)
    processOutboxEvents().catch(err => console.error("Error triggering outbox processing:", err));


  } catch (error) {
    console.error('[users] Error creating user or event:', error);
    // Verifica se o erro foi de violação de chave única (email duplicado pego na transação)
    if (error.code === 'P2002' && error.meta?.target?.includes('email')) {
       return res.status(409).json({ error: 'Email already exists (caught in transaction)' });
    }
    res.status(500).json({ error: 'Failed to create user' });
  }
});

app.get('/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const user = await prisma.user.findUnique({
      where: { id }
    });
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json(user);
  } catch (error) {
    console.error(`[users] Error fetching user ${id}:`, error);
    if (error.code === 'P2023') {
       return res.status(400).json({ error: 'Invalid user ID format' });
    }
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// ---- ROTA PUT ----
app.put('/:id', async (req, res) => {
  const { id } = req.params;
  const { name, email } = req.body || {};

  // Validação básica: Pelo menos um campo deve ser fornecido
  if (!name && !email) {
    return res.status(400).json({ error: 'At least name or email must be provided for update' });
  }

  try {
    // Verifica se o NOVO email (se fornecido) já está em uso por OUTRO usuário
    if (email) {
        const existingEmailUser = await prisma.user.findUnique({ where: { email } });
        // Se o email existe E pertence a um usuário diferente do que estamos atualizando
        if (existingEmailUser && existingEmailUser.id !== id) {
            return res.status(409).json({ error: 'New email address is already in use' });
        }
    }

    // --- TRANSAÇÃO ATÔMICA ---
    // Atualiza o usuário E cria o evento na mesma transação
    const updatedUser = await prisma.$transaction(async (tx) => {
      // 1. Tenta atualizar o usuário
      const user = await tx.user.update({
        where: { id },
        data: {
          // Só atualiza os campos que foram fornecidos no body
          ...(name && { name }), // Atualiza nome se name não for undefined/null/""
          ...(email && { email }), // Atualiza email se email não for undefined/null/""
        },
      });

      // 2. Cria o evento user.updated na tabela de outbox
      await tx.domainEvent.create({
        data: {
          eventType: ROUTING_KEYS.USER_UPDATED,
          payload: JSON.stringify(user) // O payload é o usuário ATUALIZADO
        }
      });
      console.log('[users] User updated and DomainEvent created in transaction for user:', user.id);
      return user; // Retorna o usuário atualizado pela transação
    });
    // --- FIM DA TRANSAÇÃO ---

    res.json(updatedUser); // Retorna o usuário atualizado

    // Opcional: Aciona o processamento do outbox
    processOutboxEvents().catch(err => console.error("Error triggering outbox processing after update:", err));

  } catch (error) {
    console.error(`[users] Error updating user ${id}:`, error);
    // Verifica se o erro é P2025 (Registro não encontrado para atualização)
    if (error.code === 'P2025') {
       return res.status(404).json({ error: 'User not found for update' });
    }
    // Verifica se o erro é P2023 (ID inválido)
    if (error.code === 'P2023') {
      return res.status(400).json({ error: 'Invalid user ID format' });
    }
    // Verifica erro de violação de chave única (email duplicado pego na transação)
    if (error.code === 'P2002' && error.meta?.target?.includes('email')) {
      return res.status(409).json({ error: 'Email address conflict during update (caught in transaction)' });
    }
    res.status(500).json({ error: 'Failed to update user' });
  }
});
// ---------------------

// Endpoint para acionar manualmente o processamento do outbox (para teste/demo)
app.post('/publish-events', async (req, res) => {
    console.log('[users] Manual trigger for outbox processing received.');
    const result = await processOutboxEvents();
    res.json({ message: "Outbox processing triggered.", result });
});


async function gracefulShutdown() {
  console.log('[users] Shutting down gracefully...');
  try {
    await prisma.$disconnect();
    console.log('[users] Prisma disconnected.');
    if (amqp?.conn) {
      await amqp.conn.close();
      console.log('[users] AMQP connection closed.');
    }
  } catch (e) {
    console.error('[users] Error during shutdown:', e);
  } finally {
    process.exit(0);
  }
}

process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

// --- ADICIONA ROTA DO SWAGGER ANTES DO LISTEN ---
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
// ---------------------------------------------

app.listen(PORT, () => {
  console.log(`[users] listening on http://localhost:${PORT}`);
  // Inicia um loop simples para processar eventos periodicamente (não ideal para produção)
  // Em produção, usar um worker separado ou sistema de agendamento mais robusto.
  setInterval(() => {
     processOutboxEvents().catch(err => console.error("Periodic outbox processing error:", err));
  }, 15000); // Tenta processar a cada 15 segundos
});

// Exporta o app para ser usado nos testes com Supertest
export default app;