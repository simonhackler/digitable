import app from './app.config';

void app.listen(Number(process.env.PORT ?? 2567), '127.0.0.1');
