# Административные уведомления v1

Производитель — исполнительский бот, отправитель — независимый административный процесс. Общий ресурс — PostgreSQL `notifications`; токен админского бота и общий пакет не требуются.

| Поле | Контракт |
| --- | --- |
| `bot_id` | Telegram ID админского бота из `ADMIN_BOT_TELEGRAM_ID`; в документации административного репозитория настройка производителя называется `ADMIN_TELEGRAM_BOT_ID` |
| `recipient_chat_id` | telegram_user_id активного admins с notify_executor_registrations=true; по одному событию каждому подписчику |
| `event_key` | `<bot_id>:<recipient_chat_id>:executor-registered:<executor_id>`, стабилен при повторе |
| `executor_id` | Обязательный FK нового исполнителя |
| `request_id` | NULL |
| `payload` | Ровно `{"v":1,"type":"executor_registered"}` |

Производитель не задаёт служебные status/attempts/lease/error/sent поля. Используются defaults таблицы. Все изменения — в транзакции регистрации, вместе с `executors` и `invitations`. Перед INSERT выбираются все активные подписчики `admins WHERE active AND notify_executor_registrations ORDER BY id FOR SHARE`. Если подписчиков нет, регистрация завершается без событий; ошибка вставки события любому выбранному подписчику откатывает всё.

```sql
-- В транзакции получить подписчиков; $2 — bigint[] их Telegram ID.
SELECT telegram_user_id FROM admins
WHERE active AND notify_executor_registrations ORDER BY id FOR SHARE;
INSERT INTO notifications
  (bot_id, recipient_chat_id, event_key, executor_id, payload)
SELECT $1::bigint, recipient,
       $1::text || ':' || recipient::text || ':executor-registered:' || $3::text,
       $3::bigint, '{"v":1,"type":"executor_registered"}'::jsonb
FROM unnest($2::bigint[]) AS recipient
ON CONFLICT (event_key) DO NOTHING;
```

Админский sender повторно проверяет `active` и `notify_executor_registrations` адресата из outbox; читает актуальные `telegram_user_id`, `telegram_username` из `executors`. Результат: «Исполнитель зарегистрировался», Telegram ID, username при наличии, кнопка «Выбрать виды работ» с `callback_data=edit:<executor_id>`. Обработчик админского бота заново проверяет права и создаёт черновик.

Неподписанный получатель даёт `RECIPIENT_UNSUBSCRIBED`, неактивный или отсутствующий — `RECIPIENT_INACTIVE`; такой outbox помечается отправителем failed. Исполнительский процесс после INSERT не захватывает, не отправляет и не восстанавливает эти записи. Для локальной проверки используются тестовые строки временной схемы, без runtime-зависимости от админского репозитория.

Публичный контракт админского бота также поддерживает `request_created` с FK `request_id` и `global_limit` с положительными `limit`/`window_seconds`; исполнительский бот эти события не производит. Административный `reply` зарезервирован для самого админского процесса. Собственные ответы исполнителя используют отдельный внутренний `executor_reply` v1 со своим `bot_id`.

Уникальный event_key исключает повторную постановку, но не гарантирует строго однократную доставку: неизвестный результат Telegram допускает повтор. Приглашения, токены и контакты не включаются в event_key, last_error или payload административного события.

## Входящее событие назначения запроса

Исполнительский sender также принимает публичный **request_assigned v1** от клиента. Событие адресовано его собственному bot_id, содержит FK запроса и исполнителя, но не копирует контакты. Перед каждой отправкой проверяются активность получателя и актуальное назначение. [Самостоятельный контракт](request-assigned.md) описывает поля, event_key, ошибки и порядок обновления. Административные события выше и внутренний executor_reply не меняются.

[Отдельная кнопка, миграция 004 и обновление процессов](executor-registration-subscriptions.md).
