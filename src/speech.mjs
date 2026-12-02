import {requireThat} from './errors.mjs';

const maxBytes = 5 * 1024 * 1024;

export function speechService(baseURL) {
  let inFlight = 0;
  return {
    enabled: Boolean(baseURL),
    async transcribe(req) {
      requireThat(baseURL, 'Серверное распознавание не настроено.', 503);
      const type = (req.headers['content-type'] || '').split(';')[0].trim();
      requireThat(type.startsWith('audio/') || type === 'application/octet-stream', 'Нужна аудиозапись.', 415);
      requireThat(Number(req.headers['content-length'] || 0) <= maxBytes, 'Запись больше 5 МБ.', 413);
      requireThat(inFlight < 2, 'Распознавание занято. Попробуйте чуть позже.', 429);
      inFlight++;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          requireThat(size <= maxBytes, 'Запись больше 5 МБ.', 413);
          chunks.push(chunk);
        }
        requireThat(size > 0, 'Запись пустая.');
        const response = await fetch(baseURL.replace(/\/$/, '') + '/transcribe', {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(85000),
          headers: {'Content-Type': 'application/octet-stream'}, body: Buffer.concat(chunks),
        });
        if (response.status === 429) requireThat(false, 'Распознавание занято. Попробуйте чуть позже.', 429);
        requireThat(response.ok, 'Не удалось распознать запись. Попробуйте записать короткую фразу.', 502);
        const result = await response.json();
        requireThat(typeof result.text === 'string', 'Некорректный ответ распознавания.', 502);
        return {text: result.text.trim().slice(0, 2000)};
      } catch (error) {
        if (error.status) throw error;
        requireThat(false, 'Сервер распознавания временно недоступен.', 503);
      } finally { inFlight--; }
    },
  };
}
