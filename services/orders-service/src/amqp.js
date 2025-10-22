import amqplib from 'amqplib';
// --- IMPORTA A BIBLIOTECA ---
import retry from 'async-retry';
// --------------------------

export async function createChannel(url, exchange) {
  console.log('[AMQP] Attempting to connect...');

  // --- ENVOLVE A LÓGICA EM RETRY ---
  const { conn, ch } = await retry(async bail => {
    // bail é uma função que podemos chamar para parar de tentar (ex: erro de autenticação)
    try {
      const connection = await amqplib.connect(url);
      // Adiciona listener para fechar/erro para sabermos se a conexão cair DEPOIS de estabelecida
      connection.on('error', (err) => {
        console.error('[AMQP] Connection error:', err.message);
        // Aqui poderíamos tentar reconectar ou alertar
      });
      connection.on('close', () => {
        console.warn('[AMQP] Connection closed.');
         // Aqui poderíamos tentar reconectar
      });

      const channel = await connection.createChannel();
      await channel.assertExchange(exchange, 'topic', { durable: true });
      console.log('[AMQP] Connected and channel created!');
      return { conn: connection, ch: channel };
    } catch (err) {
      console.error('[AMQP] Connection attempt failed:', err.message);
      // Se for um erro específico que não deve ter retry (ex: credenciais inválidas),
      // podemos chamar bail(err);
      // Por agora, vamos tentar novamente para qualquer erro de conexão inicial.
      throw err; // Lança o erro para o retry tentar novamente
    }
  }, {
    retries: 5, // Número máximo de tentativas
    factor: 2, // Multiplicador do tempo de espera (backoff exponencial)
    minTimeout: 1000, // Tempo mínimo de espera (1 segundo)
    maxTimeout: 5000, // Tempo máximo de espera (5 segundos)
    onRetry: (err, attempt) => {
      console.warn(`[AMQP] Retrying connection (attempt ${attempt})...`);
    }
  });
  // -------------------------------

  return { conn, ch };
}
