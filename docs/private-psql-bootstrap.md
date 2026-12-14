# Alta privada de un SUPER_ADMIN con psql

El ejecutor fija el endpoint directo aprobado, la base `neondb` y el rol `neondb_owner`. Comparte con el [preflight privado](private-psql-preflight.md) el cliente portátil, la verificación del bundle CA, `sslmode=verify-full`, `channel_binding=require`, el entorno aislado y los hashes del commit Production aprobado.

## Secuencia de la sesión

1. Verificar localmente el cliente y la CA, cotejar los archivos de migración con los blobs del commit aprobado y validar la cuenta. Normalizar el correo con la misma regla que el bootstrap integrado. La contraseña debe tener entre 12 y 128 unidades UTF-16 y hasta 72 bytes UTF-8. Generar el hash bcrypt de coste 12 en Node.js.
2. Abrir una sola sesión psql y verificar base, rol efectivo y rol de sesión. Iniciar `SERIALIZABLE READ WRITE`. Antes de la primera consulta de la transacción, tomar `SHARE ROW EXCLUSIVE NOWAIT` sobre `public.users` y `SHARE NOWAIT` sobre `drizzle.__drizzle_migrations`. El segundo bloqueo evita que se escriba en el journal durante el cotejo y la creación.
3. Leer los tres ajustes de protección después de adquirir los bloqueos. Si alguno difiere del objetivo, probar `SET LOCAL` bajo un savepoint. Una denegación recuperada permite evaluar los valores efectivos, y cualquier otro error del ajuste bloquea la operación. Verificar también la identidad, el aislamiento y el modo de escritura. Exigir un journal exacto para Git, sin duplicados ni registros faltantes o adicionales. Comprobar que no exista un SUPER_ADMIN y que `public.users` sea una tabla ordinaria sin RLS, reglas, descendientes ni triggers de usuario habilitados.
4. Comprobar la disponibilidad del correo mediante binding. Insertar una sola fila activa y exigir el resultado `INSERT 0 1`. En una consulta separada dentro de la misma transacción, comprobar que hay exactamente un SUPER_ADMIN y verificar su UUID, correo normalizado, hash, estado y marcas de creación. Solo se devuelve un booleano al proceso.
5. Enviar `COMMIT` únicamente tras esa verificación. Requerir la etiqueta efectiva `COMMIT`, la marca posterior y la salida limpia de psql. Antes de enviar COMMIT, cualquier error cierra la sesión y PostgreSQL descarta la transacción abierta. Un fallo desde el envío de COMMIT deja el resultado incierto.

## Parámetros y registros

Node.js codifica el correo y el hash bcrypt en base64 para transportarlos como tokens seguros por stdin. psql usa `\bind` seguido de `\g` para vincularlos a `$1`, `$2` y, cuando corresponde, vincular el UUID a `$3` mediante el protocolo extendido. PostgreSQL decodifica los parámetros dentro de la sentencia fija. La codificación protege el paso por el parser de psql. La confidencialidad de la conexión depende de TLS. La contraseña de autenticación queda en Node.js. La contraseña de Neon se entrega por `PGPASSWORD` únicamente al hijo y puede ser visible para software con permisos de inspección del proceso.

El ejecutor evalúa en la sesión de escritura:

- **Errores.** Exige `log_parameter_max_length_on_error=0` y `log_error_verbosity=terse`. Puede aceptar esos valores si ya estaban establecidos. La integración anterior mostró que la verbosidad predeterminada podía registrar el hash en el DETAIL de una restricción fallida. `log_min_error_statement` decide si se registra la sentencia fija con sus marcadores. Los dos ajustes exigidos controlan el registro de los parámetros y el detalle del error. [Registro de PostgreSQL 18](https://www.postgresql.org/docs/18/runtime-config-logging.html)
- **Sentencias.** Si `log_parameter_max_length=0`, PostgreSQL omite los valores vinculados en el registro ordinario de sentencias. Con otro valor, exige `log_statement=none`, `log_min_duration_statement=-1`, `log_transaction_sample_rate=0` y que el muestreo de sentencias esté inactivo por umbral `-1` o tasa `0`. `log_duration` puede estar activo porque por sí solo registra tiempos. [Registro de PostgreSQL 18](https://www.postgresql.org/docs/18/runtime-config-logging.html)
- **Planes y auditoría.** Exige `debug_print_plan=off`. Si hay indicios de `auto_explain`, exige umbral `-1` o tasa de muestreo `0`, pues un plan puede contener valores aun con el registro explícito de parámetros desactivado. Si hay indicios de pgAudit, exige `pgaudit.log_parameter=off` o que estén desactivadas tanto la auditoría de sesión como la de objetos. Ambos controles se aplican incluso con el límite nativo en cero. [auto_explain](https://www.postgresql.org/docs/18/auto-explain.html) · [Neon sobre pgAudit](https://neon.com/blog/postgres-logging-vs-pgaudit)
- **Precarga.** Las tres listas de precarga deben ser visibles. Se admiten los módulos de almacenamiento `neon` y `neon_rmgr`, las estadísticas normalizadas de `pg_stat_statements` y los dos módulos anteriores cuando pasan sus controles. Una biblioteca desconocida bloquea el flujo. [Módulos de almacenamiento de Neon](https://github.com/neondatabase/neon/blob/main/docs/core_changes.md) · [pg_stat_statements](https://www.postgresql.org/docs/18/pgstatstatements.html)

Para el entorno Neon aprobado, el supervisor aceptó expresamente los siete nombres observados en `shared_preload_libraries`: `timescaledb`, `pg_cron`, `pg_partman_bgw`, `rag_bge_small_en_v15`, `rag_jina_reranker_v1_tiny_en`, `lakebase_vector` y `lakebase_text`. La lista utiliza identificadores exactos. El riesgo residual incluye el comportamiento interno de estos componentes del proveedor, que el ejecutor no puede verificar.

Los rechazos de logging tienen fases fijas y se emiten antes del primer binding. La comprobación de triggers, reglas y RLS reduce rutas adicionales de exposición en la tabla. Los registros internos del proveedor, la retención y la configuración de exportaciones quedan fuera de la visibilidad de esa sesión. Neon documenta que sus exportaciones de PostgreSQL no proporcionan redacción adicional. [Referencia de logs de Neon](https://neon.com/docs/reference/metrics-logs)

El campo `diagnostic` acompaña los rechazos de logging e identifica el control y una categoría fija. `not-visible` indica que el valor faltó en el resultado de `pg_settings`; una cadena vacía es válida para una lista de precarga. `permission-denied` indica SQLSTATE `42501` en un `SET LOCAL` cuyo valor requerido sigue sin aplicarse. `unknown-module` identifica la lista que contiene una biblioteca fuera de la lista aceptada, sin reproducir nombres arbitrarios. `incompatible-value`, `set-failed` e `invalid-result` distinguen un ajuste incompatible, un error al intentar cambiarlo y una respuesta inválida o incompleta. Un resultado malformado de psql también se informa sin reproducir la línea recibida.

Si una ejecución anterior solo devolvió `logging-unknown`, no es posible identificar la condición concreta a partir de ese JSON. Para resolverlo sin otro intento de escritura, basta una lectura puntual, expresamente autorizada, de la visibilidad de las tres listas de precarga y de `log_parameter_max_length`, `log_duration`, `log_min_error_statement` y la presencia de pgAudit. Si una lista visible contiene un módulo no reconocido, solo hace falta identificar ese módulo por un canal privado. PostgreSQL restringe la visibilidad de `shared_preload_libraries` y `session_preload_libraries`; Neon documenta `pg_monitor` para `neon_superuser`, pero la sesión debe confirmar los valores realmente visibles. [Configuración de PostgreSQL 18](https://www.postgresql.org/docs/18/runtime-config-client.html) · [Roles predefinidos](https://www.postgresql.org/docs/18/predefined-roles.html) · [Roles de Neon](https://neon.com/docs/manage/roles)

## Resultados

```json
{"ok":true,"outcome":"commit-confirmed","created":1}
{"ok":false,"outcome":"rejected","phase":"existing-super-admin"}
{"ok":false,"outcome":"transaction-aborted","phase":"verify-insert"}
{"ok":false,"outcome":"commit-uncertain"}
```

Un resultado incierto requiere una comprobación posterior de solo lectura, con autorización específica. Aplicá el mismo procedimiento si se interrumpe la terminal antes de recibir el resultado. No hay reintentos automáticos.

## Arnés de integración aislado

Cuando se autorice explícitamente una prueba de integración, ejecutá el arnés desde la raíz del checkout con Node.js 24. Usá la [ubicación de herramientas del preflight](private-psql-preflight.md#requisitos-y-preparación-privada) y la distribución portátil que incluye `initdb.exe`, `postgres.exe`, `pg_ctl.exe` y `psql.exe`.

```powershell
node .\scripts\private-psql-bootstrap.integration.mjs
```

El arnés crea un clúster descartable de PostgreSQL 18.7 en loopback, en un puerto libre, con SCRAM y datos sintéticos. Usa su propia configuración sintética y deja intacto `.env.bootstrap.local`. Probó binding, bloqueos, etiquetas de comando, rechazos y una restricción fallida. También terminó una conexión después de verificar la fila y antes de que el servidor recibiera COMMIT. La pérdida de confirmación después de un COMMIT efectivo se cubre por simulación. El arnés detiene el clúster, informa el estado final y deja su ruta y log bajo el directorio temporal.

## Ejecución privada

El propietario ya comprobó los permisos y revisó visualmente las integraciones externas. Se puede solicitar una autorización puntual de escritura que incluya los controles dentro de la propia sesión. Una configuración activa o insuficientemente visible cierra la sesión antes de transmitir datos de la cuenta. Si ocurre, conservar el JSON para evaluación y no repetir automáticamente.

Con autorización específica de escritura en Production, abrí una Windows Terminal privada sin grabación ni transcripción. Desde la raíz del checkout, seguí los [requisitos y la preparación privada del preflight](private-psql-preflight.md#requisitos-y-preparación-privada), incluida la creación de `.env.bootstrap.local` con la única línea `NEON_PASSWORD=…`. El ejecutor solicita el correo ficticio y la contraseña de autenticación con entrada oculta. Ejecutá una sola vez con Node.js 24:

```powershell
node .\scripts\run-private-psql-bootstrap.mjs --create-super-admin
```

Compartí únicamente el JSON y eliminá `.env.bootstrap.local` al terminar. Ante rechazo o incertidumbre, detenete y conservá el resultado sanitizado.
