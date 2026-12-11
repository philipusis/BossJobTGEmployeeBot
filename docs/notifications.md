# Административные уведомления v1

Производитель — исполнительский бот, отправитель — независимый административный процесс. Общий ресурс — PostgreSQL `notifications`; токен админского бота и общий пакет не требуются.

| Поле | Контракт |
| --- | --- |
| `bot_id` | Telegram ID админского бота из `ADMIN_BOT_TELEGRAM_ID`; в документации административного репозитория настройка производителя называется `ADMIN_TELEGRAM_BOT_ID` |
| `recipient_chat_id` | `ADMIN_NOTIFICATION_TELEGRAM_ID`, положительный Telegram ID личного чата; совпадает с настройкой админского бота |
| `event_key` | `<bot_id>:<recipient_chat_id>:executor-registered:<executor_id>`, стабилен при повторе |
| `executor_id` | Обязательный FK нового исполнителя |
| `request_id` | NULL |
| `payload` | Ровно `{"v":1,"type":"executor_registered"}` |

Производитель не задаёт служебные status/attempts/lease/error/sent поля. Используются defaults таблицы. Все изменения — в транзакции регистрации, вместе с `executors` и `invitations`. Перед INSERT активный `admins` получателя проверяется под `FOR SHARE`. При отсутствии допуска получателя регистрация откатывается; приглашение сохраняется для повтора.

```sql
INSERT INTO notifications
  (bot_id, recipient_chat_id, event_key, executor_id, payload)
VALUES ($1, $2,
        $1::text || ':' || $2::text || ':executor-registered:' || $3::text,
        $3, '{"v":1,"type":"executor_registered"}'::jsonb)
ON CONFLICT (event_key) DO NOTHING;
```

Админский sender проверяет совпадение получателя и его `active` повторно; читает актуальные `telegram_user_id`, `telegram_username` из `executors`. Результат: «Исполнитель зарегистрировался», Telegram ID, username при наличии, кнопка «Выбрать виды работ» с `callback_data=edit:<executor_id>`. Обработчик админского бота заново проверяет права и создаёт черновик.

Неправильный получатель даёт `WRONG_RECIPIENT`, неактивный — `RECIPIENT_INACTIVE`; такой outbox помечается отправителем failed. Исполнительский процесс после INSERT не захватывает, не отправляет и не восстанавливает эти записи. Для локальной проверки используются тестовые строки временной схемы, без runtime-зависимости от админского репозитория.

Публичный контракт админского бота также поддерживает `request_created` с FK `request_id` и `global_limit` с положительными `limit`/`window_seconds`; исполнительский бот эти события не производит. Административный `reply` зарезервирован для самого админского процесса. Собственные ответы исполнителя используют отдельный внутренний `executor_reply` v1 со своим `bot_id`.

Уникальный event_key исключает повторную постановку, но не гарантирует строго однократную доставку: неизвестный результат Telegram допускает повтор. Приглашения, токены и контакты не включаются в event_key, last_error или payload административного события.
