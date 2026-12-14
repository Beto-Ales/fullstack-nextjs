# Verificación privada de Production con psql

Este procedimiento requiere autorización específica antes de abrir una conexión. Reconfirmá en Neon Console el vínculo entre el endpoint directo aprobado y la rama Production. Si la rama está archivada o requiere reactivación, acordá ese efecto antes de ejecutar. Detenete si se exige una operación manual.

## Requisitos y preparación privada

Usá Windows, Node.js 24 y Git disponibles en `PATH`, las dependencias del lockfile instaladas y una copia local del commit Production aprobado. Ejecutá los comandos desde la raíz del checkout. Las rutas de los scripts son relativas al checkout.

Las herramientas portátiles quedan fuera del repositorio. El ejecutor busca psql 18.7 y el bundle CA en estas rutas relativas al perfil de Windows:

- `$env:USERPROFILE\AppData\Local\Temp\AWC-tools-postgresql-18.7-4-x64\extracted\pgsql\bin\psql.exe`
- `$env:USERPROFILE\AppData\Local\Temp\AWC-tools-postgresql-18.7-4-x64\mozilla-ca-verified.pem`

Conservá la distribución portátil completa para que psql encuentre sus dependencias. El ejecutor verifica el SHA-256 del bundle CA antes de conectarse y exige `e356a5219f234da64b8589947e3a6f1ed9fc0906358c8d354d804bf3c0ff2f12`. Podés comprobarlo localmente con `Get-FileHash -Algorithm SHA256`. En el mismo directorio de herramientas, el nombre `no-password-file` debe quedar libre.

Desde una Windows Terminal privada, fuera de Codex y sin grabación ni transcripción, copiá `bootstrap.env.example` como `.env.bootstrap.local` en la raíz del checkout solo si aún no existe. Comprobá la exclusión con `git check-ignore -v -- .env.bootstrap.local`. No lo agregues a Git ni uses una excepción de forzado.

Completá personalmente la única línea `NEON_PASSWORD=` con la contraseña justo después del signo igual. Usá texto literal sin comillas, comentarios ni otras variables. Este archivo guarda la contraseña **en texto claro**. Limitá su acceso a tu cuenta, mantenelo fuera de carpetas compartidas o sincronizadas y no lo abras en una sesión supervisada por Codex. Eliminá `.env.bootstrap.local` al terminar, incluso si la comprobación falla. Las copias de seguridad o cachés pueden conservar el contenido.

Con la autorización de conexión y desde el worktree, ejecutá una sola vez:

```powershell
node .\scripts\run-private-psql-preflight.mjs --verify
```

La contraseña se lee localmente y se entrega como `PGPASSWORD` solo al proceso hijo de psql. Puede quedar accesible a software con permisos de inspección de procesos. El ejecutor usa un cliente portátil local, un bundle de CA verificado, un destino fijo, TLS con verificación de hostname y channel binding obligatorio. Omite psqlrc y los valores de conexión heredados, e impide consultar un archivo de contraseñas guardadas.

Compartí únicamente el JSON que imprime el ejecutor. Ante un error, una discrepancia del journal o un recuento de administradores inesperado, detenete sin reintentar.

## Cotejo exacto en solo lectura

El ejecutor lee los objetos locales de Git del commit Production aprobado `1e7f49c5ef4f3041132fa97ee4388576551c827c` con `git cat-file blob`, junto con sus equivalentes en el worktree. Antes de abrir psql, exige que el journal y los 17 SQL sean idénticos al convertir CRLF a LF solo para esa comparación. Aplica el algoritmo de Drizzle ORM 0.44.7 a cada representación original, con SHA-256 sobre el SQL completo decodificado como UTF-8. Drizzle registra `when` del journal en `created_at`. El cotejo exige tiempos estrictamente crecientes y comprueba el hash de cada tiempo. La consulta ordena por `created_at` y usa el ID para desempatar.

La verificación de identidad, la comprobación de tablas, la lectura del journal, el recuento de todos los usuarios con rol `SUPER_ADMIN` y la lectura de `log_parameter_max_length` y `log_parameter_max_length_on_error` en `pg_settings` comparten una transacción `REPEATABLE READ READ ONLY`. La señal final de psql se emite después de `ROLLBACK`. Ante un error de SQL que interrumpe psql, el cierre de la conexión aborta la transacción.

Ejemplo de estructura de salida para un cotejo exacto:

```json
{"ok":true,"tlsVerified":true,"channelBindingRequired":true,"readOnly":true,"identityVerified":true,"versionNumber":180007,"journalRows":17,"distinctJournalHashes":17,"migrations":{"exact":true,"match":"git","orderMatches":true,"expectedRows":17,"differingLocalHashes":17,"gitOnlyRows":17,"worktreeOnlyRows":0,"bothRows":0,"missingRows":0,"additionalRows":0,"duplicateRows":0,"divergentRows":0},"superAdminCount":0,"logParameterMaxLength":-1,"logParameterMaxLengthOnError":0}
```

Los valores remotos del ejemplo son ilustrativos. `match` toma los valores `git`, `worktree` o `both` cuando coincide una representación completa o cuando coinciden las dos. `mixed-line-endings` indica que todas las filas coinciden con alguna representación y que el journal combina filas exclusivas de Git y del worktree. Ese resultado devuelve `ok: false` y requiere evaluación del supervisor. `mismatch` indica discrepancias fuera de esas variantes o en la estructura del journal. Un tiempo local sin fila cuenta como faltante. Una fila sin tiempo esperado disponible cuenta como adicional. Una fila que repite un tiempo o un hash cuenta como duplicada y puede contar también como adicional o divergente. Una fila con el tiempo esperado y un hash distinto de ambos candidatos cuenta como divergente.

`ok` indica cotejo exacto independientemente de `superAdminCount`. Los errores operativos devuelven solo `ok: false` y una fase fija. La salida omite hashes y datos personales. Los dos valores efectivos de logging se informan como límites en bytes, con `-1` para longitud ilimitada y `0` para deshabilitar el registro bajo el ajuste correspondiente. Su alcance se limita a PostgreSQL y a esta sesión.

## Comprobación puntual de permisos de logging

Con una autorización de conexión independiente, usá la misma Windows Terminal privada y el procedimiento de credenciales descrito arriba. Desde el worktree, ejecutá una sola vez:

```powershell
node .\scripts\run-private-psql-preflight.mjs --check-logging-permissions
```

El modo verifica la identidad y el carácter de solo lectura de la transacción. Para cada parámetro compara el permiso informado por `has_parameter_privilege` con el resultado real de `SET LOCAL`. Un savepoint permite recuperar un intento fallido y comprobar los demás. Un parámetro que cualquier rol puede ajustar puede aplicarse aunque no tenga un permiso explícito. La salida requiere la etiqueta de servidor `ROLLBACK` y la marca posterior de psql. El modo omite el journal, las tablas de la aplicación y los datos de la futura cuenta. [Privilegios de PostgreSQL](https://www.postgresql.org/docs/18/ddl-priv.html) · [SET LOCAL](https://www.postgresql.org/docs/18/sql-set.html)

`ok` es verdadero cuando se aplican los tres ajustes y se confirma el rollback. `logging-settings` señala un ajuste rechazado, fallido o con valor inesperado. `effective` muestra el valor esperado si se observó y `null` en caso contrario. Si el valor ya estaba configurado, el campo `status` sigue distinguiendo si el intento se aplicó o fue rechazado.

La consulta lee la presencia de pgAudit en `pg_extension` y, en `pg_settings`, si hay categorías de sesión habilitadas, si hay un rol de auditoría de objetos configurado y si se registran parámetros. Un valor `null` indica que el ajuste no fue visible en esa sesión. La presencia de un rol no identifica qué objetos audita. Los ajustes nativos de PostgreSQL y la auditoría de pgAudit controlan fuentes de registro distintas. [Registro de PostgreSQL](https://www.postgresql.org/docs/18/runtime-config-logging.html) · [Neon sobre pgAudit](https://neon.com/blog/postgres-logging-vs-pgaudit)

En **Integrations** del proyecto de Neon, revisá si una integración existente exporta **Postgres logs**. Neon exporta el registro de PostgreSQL tal como se emite y no ofrece una garantía de redacción de parámetros en esa exportación. SQL solo informa lo visible en la sesión y no determina exportaciones, retención ni otros controles del proveedor. Revisá estas opciones de forma pasiva, sin cambiar la auditoría. [Integración OpenTelemetry de Neon](https://neon.com/docs/guides/opentelemetry) · [Referencia de métricas y logs de Neon](https://neon.com/docs/reference/metrics-logs)

## Diagnóstico del bloqueo de logging

Con una nueva autorización para una única conexión, usá la preparación privada de credenciales descrita arriba y ejecutá desde el worktree:

```powershell
node .\scripts\run-private-psql-preflight.mjs --diagnose-logging
```

Este modo usa la misma política y los mismos `SET LOCAL` con savepoints que el bootstrap de escritura. Verifica identidad y modo `READ ONLY` y requiere la etiqueta `ROLLBACK` y la marca posterior de psql. Examina todos los controles evaluables en la misma conexión, sin consultar usuarios ni migraciones. `blockers` muestra los impedimentos con categorías fijas. `deniedSetLocal` incluye también denegaciones compatibles con la política. Las listas de precarga distinguen valores vacíos, no visibles, inválidos y módulos desconocidos. Se informan hasta ocho nombres simples por lista, con un recuento de los omitidos. La comprobación termina sin un resultado de política si falla la identidad, la sesión o el rollback.

La sesión solo puede evaluar la configuración que PostgreSQL le presenta. Los logs internos, la retención y los destinos de exportación de Neon quedan fuera de la comprobación.

## Diseño de la escritura

La implementación privada y su procedimiento de autorización se describen en [Alta privada de un SUPER_ADMIN con psql](private-psql-bootstrap.md).

Usar un ejecutor privado de Node.js que lance una sola sesión de psql/libpq. Reutilizar la configuración estricta del ejecutor privado para el endpoint directo, la base, el rol, `sslmode=verify-full` y `channel_binding=require`. Extraer entonces las reglas reutilizables del bootstrap integrado para normalizar y validar el correo, aplicar sus límites de contraseña (12 a 128 unidades UTF-16 y máximo 72 bytes UTF-8), y generar en memoria el hash bcrypt de coste 12 y el UUID.

Verificar base, rol efectivo y rol de sesión antes de iniciar la escritura. Abrir una transacción `SERIALIZABLE` y adquirir un bloqueo de tabla `SHARE ROW EXCLUSIVE` con `NOWAIT` sobre `public.users` antes de la primera consulta que tome el snapshot. Esto impide que dos ejecuciones, o una ejecución y otra escritura sobre usuarios, se intercalen entre el chequeo y el alta. Dentro de la transacción, abortar ante un `SUPER_ADMIN` existente, un correo normalizado ocupado o una discrepancia del journal. Insertar una sola fila activa y confirmar únicamente tras comprobar el resultado del INSERT. Ante bloqueo ocupado, abortar la operación. Ante un COMMIT incierto, verificar por separado en solo lectura bajo una nueva autorización antes de considerar un reintento.

Mantener la contraseña de la cuenta ficticia en Node.js y pasar a psql los parámetros del INSERT por stdin y mediante binding, con eco desactivado y salida sanitizada. Usar `PGPASSWORD` solo en el entorno del hijo para la contraseña de conexión. Antes de autorizar la escritura, probar localmente el binding y el tratamiento de errores de psql, y confirmar que el servidor y sus integraciones no registren parámetros ni datos de errores sensibles. El bloqueo protege durante la transacción. Una regla permanente de unicidad del rol requeriría una restricción de esquema y queda fuera de este diseño.
