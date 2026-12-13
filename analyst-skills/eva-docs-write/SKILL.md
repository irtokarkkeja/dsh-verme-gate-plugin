---
name: eva-docs-write
description: Use when the task is скопировать, создать, дополнить, исправить или переструктурировать документ базы знаний EvaTeam через нативные тулзы MCP, согласовать черновик или опубликовать его.
user-invocable: true
disable-model-invocation: false
---

# Запись в EvaTeam

Имена `mcp__verme*__evateam_*` и параметры — из схемы.
Перед записью прочитай `references/native-tools.md`.

## Копия или правка

Копия по просьбе — только `evateam_copy_document`. Нет инструмента или отказ — остановись, сообщи причину.
Не собирай копию вручную. Правь `evateam_patch_document` по тому же `code`; не создавай дубликат.
Для слов и ячеек — `replace_text`, `replace_cell_text`; адресные операции отдельным batch (справочник).

## Правки

1. Прочитай `evateam_get_document(code_or_id=...)`. При `draft_status: differs` перечитай с `draft=true`
   и продолжай от него с `adopt_draft=true`.
   Созданный без публикации документ — только черновик: `patch` правит его (`base: text_draft`,
   без `adopt_draft`), сброс пустыми `patches` отклонён — очистил бы документ; целиком —
   `evateam_update_document` с `overwrite_draft=true` и ревизией черновика.
   Перед заменой прочитай весь черновик (`offset_chars`), сохрани чужие правки. Версия — `snapshot.source`.
2. Batch (1–20 ops): блочные и табличные (`table_insert_row`) можно смешивать.
   Batch атомарен, ops идут по порядку: неверный op — ничего не записано.
   Передай `snapshot.revision` как `expected_revision`. Сначала `dry_run=true`, покажи `diff`,
   затем тот же batch с той же ревизией без dry_run.
3. Проверь `commit.outcome`. Только `confirmed` с `mode=draft` подтверждает запись, опубликованная версия не изменилась.
   `storage=exact`: сервер перечитал ожидаемые байты.
   `storage=normalized`: сохранённый HTML пересериализован — норма, не ошибка, он и есть база.
   `scope=process_local`, `external_atomic=false`: внешней атомарности нет.
   `rejected`: хранилище отказало, документ не изменился, причина в `write_error`; сообщи, вслепую не повторяй.
   `conflict` требует перечитывания. `draft_changed_since`/`published_changed_since` —
   с `conflict` или `warning`: базу или черновик меняли вне наших записей; сверь прежние правки
   с `patch_summary` прошлого ответа, до `adopt_draft` повтори потерянное.
   `unknown` (`reason=storage_not_confirmed`) означает: запись могла примениться — прочитай черновик с `draft=true`.
   Изменение есть и верно — продолжай с `adopt_draft=true` и `expected_revision=<stored_revision>`;
   нет или неверное — согласуй с пользователем. При unknown/ошибке/таймауте не повторяй запись вслепую,
   `overwrite_draft` повтором не делай.
4. После каждой записи перечитай документ с `draft=true`: ревизия и `table_id` устарели,
   следующий batch — от сохранённого черновика. Покажи `patch_summary`, `structure_diff` и ссылку `?vf=draft`.

Нет поля — остановись и сообщи.
Не обходи транспортную ошибку дополнением, дроблением или перекодировкой payload: перечитай, потом решай.

## Блочные ops

| op | якорь | действие |
|---|---|---|
| replace_block | полный текст блока | заменить блок |
| append_inline | полный текст блока | дополнить внутри блока |
| insert_after / insert_before | текст блока | вставить рядом |
| delete_block | текст блока | удалить |
| replace_section | heading | переписать тело секции |
| append | — | дописать |

`find`/`heading` цитируй полностью; при 0 или >1 совпадениях перечитай кандидаты, дубли различает `context_before`.
Для дополнения внутри блока используй `append_inline`, не `replace_block`, только новый фрагмент.
`replace_block` заменяет таблицу целиком, строку адресно не добавляет.

## Строки таблиц

1. Читай `view="tables"`: число таблиц, `supported`.
   Строки: `table_index`, тот же `draft` (`row_offset`/`row_limit`), индексы с 0.
2. `table_insert_row`: текущий `table_id`, `after_row`, `cells` по числу колонок.
3. Проверь `table_changes`, число таблиц и строки черновика. `cell_details` — адреса ссылок и оформление. Обрезано — дочитай `view="cell"`.

`stale` — перечитай и проверь строку. `supported=false` — остановись.
Отдельные таблицы — только по прямой просьбе, не fallback.
В ревью — все исходные требования, включая непроверенное.

## Защита черновика

Накопление работает при `identity_check` `ok` и `unverified`.
`none` (нет e-mail владельца ключа — администратор ключа), `unresolved` (адрес не сопоставлен
с персоной — справочник Евы), `gateway placeholder` (поправка шлюза не загружена — администратор шлюза):
накопление выключено; скажи пользователю один раз, кому обращаться, и остановись, не зацикливайся.
Личный токен сам не подтверждает личность.
Маркеры `[ai-patch:…]` не удаляй.
`marker_comment` с началом `off:` — маркера нет.
`adopt_draft=true` — база только прочитанного черновика.
Чужой черновик и изменившуюся базу автоматически не затирай. `overwrite_draft=true` стирает правки
и начинает от опубликованного текста. `patches: null` сбрасывает черновик; оба —
по явной просьбе, согласуя потери. `noop` — отсутствие изменений, не гарантия повтора: append дублируется.

## Публикация и создание

`evateam_publish_document` — один раз в конце и только по явной просьбе «опубликуй» после показа `patch_summary`.
Проверь `approval_gates`. Нативного подтверждения инструмента нет. Просьбы нет — публикации нет.
`publish: true` у create/update требует той же просьбы. Создание — черновик:
`evateam_create_document(name, markdown, project_code, parent_code)`, project — из `evateam_list_projects`.
`evateam_update_document` заменяет черновик целиком (`replaced_draft`): только полная перезапись.

## PII и разметка

Маски `ORG(n):…`, `PER(n):…`, `EMAIL(n):…`, `PHONE(n):…` — не текст документа, исключи из патча.
`span style`: `color` — цвет текста, `background-color` — фон.
Markdown конвертируется серверно; `plantuml` — карточка макроса.
REST: `references/rest-api.md`, эталон DOC-000307, сверка `evateam_check_document`.
