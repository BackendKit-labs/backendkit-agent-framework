# SPEC-0047: límite acumulado del apoderamiento

**Fecha:** 2026-11-29
**Estado:** **Implementada.** F0 aprobada por el autor (2026-11-29). F1 y F3 publicadas en v0.50.28 (`agent-core` 0.49.23, `agent-mandates` 0.1.9). F2 publicada en v0.50.29 (`agent-core` 0.49.24, `agent-usage` 0.1.0, `agent-mandates` 0.1.10), con medidas exactas en millonésimas. F4, la guía «Cap a mandate in total» y la documentación de los conceptos, sin publicar en la web.
**Origen:** auditoría externa del 2026-11-26, hallazgo B-13: «los apoderamientos limitan por operación, nunca en total». SPEC-0045 (D5 y pregunta 3) ya lo dejó fuera y decidió darle una especificación propia con una interfaz `UsageStore`.
**Depende de:**
- SPEC-0043 (apoderamiento) y SPEC-0045 (medidas, D11 `appliesTo`);
- la unificación del importe como medida (`agent-core` 0.49.22): todo tope es una medida, y el importe es `{ name: 'amount', unit: <divisa> }`;
- `packages/core/src/governance/mandate.ts`, `packages/mandates` y los journals de SPEC-0028, como modelo para tener una implementación por almacén.

**Tipo de cambio:**
- en `core`, un contrato nuevo (`UsageStore`), un campo opcional en `Mandate.limits.measures` y un gancho posterior a la ejecución en la decisión de una política;
- en `agent-mandates`, un perfil nuevo de la credencial;
- una implementación de `UsageStore` por almacén.

**Objetivo:** que un apoderamiento firmado pueda decir **«hasta N en total»**, además de «hasta N por operación», sobre cualquier medida (filas borradas, destinatarios, importe) y sobre el número de veces que se usa. Y que ese total se cumpla con varias llamadas a la vez, varios procesos y reinicios, sin que el framework conozca ninguna lógica de negocio.

## 1. Problema

Hoy cada tope de `limits.measures` se compara con **una** llamada (`mandateCovers`). Un apoderamiento de «máximo 10 filas» deja borrar 10 filas en cada una de mil llamadas. Uno de «máximo 1000 EUR» deja hacer cien pagos de 999. Uno de «5 destinatarios» deja enviar 200 correos de 5. Quien lee el apoderamiento entiende un presupuesto; el framework aplica un tope por transacción.

**Lo que se hace hoy en su lugar** es una `ToolPolicy` del operador con su propio contador: no va firmada, no la emite quien tiene autoridad y cada operador la reescribe, con sus propias carreras entre llamadas simultáneas. Para lo crítico (el principio de SPEC-0045) eso no basta. SPEC-0045 §3 ya lo anticipaba: «para un contador de acciones críticas ("máximo 3 borrados al día") ya no lo sería».

**Por qué no es un cambio pequeño:**
- **Un total necesita estado:** cuánto se ha usado ya. Ese estado tiene que ser atómico entre llamadas simultáneas y compartido entre procesos.
- **Hay que saber qué pasó:** una llamada que falló puede haber tenido efecto o no.
- **Ninguna política ve el resultado:** el contrato actual (`ToolPolicy.decide`) decide **antes** de ejecutar y nunca se entera de lo que pasó después.

## 2. Decisiones propuestas

| # | Pregunta | Propuesta |
|---|---|---|
| D1 | ¿Cómo dice el apoderamiento «en total»? | Un campo opcional en cada medida: `{ name, max?, total?, unit?, window? }`. `max` sigue siendo el tope por operación y `total` el acumulado; una medida puede tener uno, el otro o los dos. Una medida sin `max` ni `total` no vale (no es un tope). El importe acumulado es `{ name: 'amount', total: 5000, unit: 'EUR' }`, sin nada especial para el dinero. |
| D2 | ¿Total sobre qué periodo? | **Aprobada.** Por defecto, **la vida del apoderamiento**: de `validFrom` a `validUntil`, bajo su `id`. Opcionalmente, una **ventana deslizante** en segundos (`window: { seconds: 86400 }`: «como mucho 3 borrados en cualquier periodo de 24 horas»).<br><br>**Cubos de un minuto:** la ventana se guarda en tramos de un minuto, así el almacén no crece con cada llamada. La precisión que se pierde es, como mucho, de un minuto, y siempre a favor de contar: un uso sale de la ventana como pronto un minuto después de lo exacto, nunca antes.<br><br>**Nada de calendario** («por día natural», «por mes»): obliga a decidir zona horaria, festivos y el cambio de hora, que SPEC-0045 (pregunta 2) ya dejó fuera. Una ventana deslizante solo necesita el reloj. |
| D3 | ¿Cómo se cuentan los usos, sin medir nada? | **Aprobada:** un límite aparte, `limits.uses: { total, window? }`, que no es una medida. Cada llamada cubierta por el apoderamiento es un uso. `limits.uses: { total: 50 }` significa «como mucho 50 usos del apoderamiento».<br><br>**Por qué no una medida reservada `calls`:**<br>- hoy una credencial del perfil 2 puede tener una medida `calls` con el significado que le dé el operador (llamadas a una API externa, por ejemplo), y reservar el nombre le cambiaría el sentido sin avisar;<br>- un tope por operación de usos siempre valdría 1: contar usos es una propiedad del apoderamiento, no algo que se lee en la llamada.<br><br>No contradice la unificación del importe: allí se quitó lo especial del dinero; `uses` no mide nada de la llamada. |
| D4 | ¿Quién guarda lo usado? | **Aprobada.**<br>- **El contrato:** uno nuevo de `core`, `UsageStore`, con su batería de conformidad, como la de los journals (SPEC-0028 F0). `mandatePolicy({ usage: store })`.<br>- **En `core`:** las implementaciones en memoria y en archivo.<br>- **SQL y Redis:** en un paquete nuevo, `@backendkit-labs/agent-usage`, sin dependencia de driver. Recibe el handle (`node:sqlite`, `better-sqlite3`, un pool de `pg`, un cliente `ioredis`) y reutiliza por dentro los adaptadores SQL de `agent-flow-sql`.<br>- **Por qué un paquete aparte:** `agent-flow-queue` arrastra BullMQ, y meterlo en `agent-flow-sql` obligaría a instalar un paquete de flows para algo que no lo es. |
| D5 | ¿Cómo se evita que dos llamadas simultáneas pasen las dos? | **Reservar antes de ejecutar y liquidar después.** `reserve` comprueba y aparta la cantidad **en una sola operación atómica** (en Redis un script Lua; en SQL un `UPDATE ... WHERE usado + n <= total`; en archivo, con el lock de SPEC-0014). Si no cabe, la llamada queda **fuera del alcance**, igual que un tope por operación superado (SPEC-0045 D3: pregunta a una persona o deniega). |
| D6 | ¿Qué pasa cuando la llamada falla? | **Se cuenta**, salvo que conste que **no empezó**. El framework no sabe si un pago que dio error se cobró o si un correo que agotó el tiempo salió, y una fila borrada o un correo enviado no se deshacen. Se libera la reserva solo cuando la herramienta no llegó a ejecutarse: otra política la denegó, el motor la abortó antes de empezar o la validación de argumentos la rechazó. Un operador cuya herramienta **sabe** que no tuvo efecto puede lanzar `NoEffect` para liberarla. La regla es fallar cerrado: ante la duda, el total se gasta, nunca se regala. |
| D7 | ¿Cómo se entera la política del resultado? | Un gancho nuevo y opcional en cualquier decisión (`allow`, `ask` o `deny`): `settle(outcome)`, con `ok`, `error`, `timeout`, `aborted` o `not_started` (los `AuditOutcome` de hoy, más el último). Es aditivo: una política sin `settle` funciona como hoy.<br><br>**Quién lo llama:** quien ejecuta la llamada, exactamente una vez, en un `finally`:<br>- el motor (`executeToolCall`);<br>- el servidor de herramientas MCP;<br>- los pasos de herramienta de un flow, que reciben el gancho con la aprobación del paso y lo liquidan con el resultado del paso.<br><br>**Cómo se decide el resultado:** con `not_started` si la herramienta no llegó a empezar (la composición no dio `allow`, una aprobación pendiente, un aborto antes de empezar, credenciales rechazadas, un `beforeTool` que lanza). Con el resultado real si empezó; un aborto **durante** la ejecución cuenta.<br><br>**Composición:** `combineDecisions` reparte el `settle` a **todas** las decisiones, también a las que perdieron (el apoderamiento reservó y otra política denegó: se libera).<br><br>**Comprobaciones que no ejecutan:** pasan `ToolCall.preview: true`, y una política con estado no reserva nada. Son el listado de `tool_search`, la comprobación de si un agente puede aprobar y la misma en el servidor MCP.<br><br>**Si `settle` falla:** el almacén caído no rompe el resultado de la herramienta; se audita y la reserva queda pendiente, que es el lado cerrado. |
| D8 | ¿Y los reintentos? | La reserva lleva una clave, que es **la misma clave de idempotencia que recibe la herramienta** (`ctx.idempotencyKey` en el motor, `runId:stepId:attempt` en un flow), nunca un hash de los argumentos. Así, dos pagos legítimos e idénticos cuentan dos veces (la lección de la auditoría C-04), y un reintento con la misma clave **no vuelve a contar**: devuelve la misma reserva. El contador deduplica exactamente donde la herramienta deduplica su efecto. |
| D9 | ¿Qué pasa con una reserva que nunca se liquida (el proceso murió)? | **Sigue contando.** No caduca sola, porque liberarla podría regalar total a una llamada que sí tuvo efecto. El operador la resuelve con una herramienta explícita (`store.pending(mandateId)` y `store.release(token, { by, reason })`), que queda en la auditoría. |
| D10 | ¿Cuenta una llamada fuera del apoderamiento que una persona aprobó? | **Aprobada: sí, cuenta.** El total mide lo que el agente hizo en nombre de la persona bajo ese poder, y la aprobación solo autoriza **superar** el poder, no hacerlo invisible. Si no contara, una cadena de aprobaciones podría vaciar un presupuesto que el emisor firmó. Si la aprobación hace que el total se pase, el total queda superado y las llamadas siguientes quedan fuera del alcance. |
| D11 | ¿Cómo viaja en la credencial? | Un perfil nuevo, `vct` 3 (`urn:backendkit:mandate:3`), con `total` y `window` en las medidas y `limits.uses`.<br><br>Los verificadores de hoy rechazan una clave de medida que no conocen («a restriction this verifier cannot enforce») y también una clave de `limits` desconocida. Así, una credencial nueva presentada a un verificador viejo **se rechaza**: nunca pierde el total.<br><br>`issueMandate` emite el 3 solo si alguna medida trae `total` o `window`, o si hay `uses`. |
| D12 | ¿Qué garantiza el total, si el estado lo guarda el operador? | **Aprobada.** Que **un mismo `UsageStore`** no deja pasar más del total. Dos despliegues que usan el mismo apoderamiento con almacenes separados gastarían el total dos veces.<br><br>Por eso, con un total (de una medida o de `uses`), `mandatePolicy` exige que el apoderamiento esté atado a un agente (`agent` o `agentIdentity`, SPEC-0044). Si no lo está, la llamada queda fuera del alcance.<br><br>Que el emisor lleve la cuenta (un monedero, un banco) queda fuera de esta especificación (§3). |
| D13 | ¿Qué queda en la auditoría? | El evento de una llamada cubierta guarda, por cada total (las medidas y `uses`), lo usado tras ella y lo que queda (`usage: { measures: [{ name, used, total }], uses?: { used, total } }`; los usos van aparte porque una credencial ya emitida puede tener una medida que se llame `uses`), y la liquidación (`settled: 'counted' \| 'released'`). Una llamada que no cabe da como motivo «the mandate allows 5000 amount in total, 4800 used, this call needs 300». |
| D14 | ¿Y si la política tiene `usage` pero el apoderamiento no tiene totales, o al revés? | Sin totales, `usage` no se consulta: es lo de hoy. Con un total y **sin** `usage`, la llamada queda **fuera del alcance**, con el motivo «the mandate caps "x" in total and this policy keeps no usage». Un tope que nadie lleva no es un tope. |

### Ejemplo

```ts
const policy = mandatePolicy({
  verifier,
  usage: new RedisUsageStore({ redis }),   // de @backendkit-labs/agent-usage; compartido por todos los procesos que usan el apoderamiento
  measureOf: {
    amount: (args) => ({ value: Number(args.amount), unit: String(args.currency) }),
    rows: (args) => ({ value: (args.ids as string[]).length }),
  },
});
// La credencial (perfil 3):
// limits: {
//   uses: { total: 50 },                                                    // como mucho 50 usos del apoderamiento
//   measures: [
//     { name: 'amount', max: 1000, total: 5000, unit: 'EUR' },              // 1000 por pago, 5000 en total
//     { name: 'rows', total: 300, window: { seconds: 86400 } },             // 300 filas en cualquier periodo de 24 horas
//   ],
// }
```

### El contrato

```ts
interface UsageStore {
  /** Atomic: if every amount fits under its total (and window), sets them aside and returns the reservation; else null and why. Same key: the same reservation. */
  reserve(r: {
    mandateId: string;
    key: string;
    amounts: Array<{ name: string; value: number; total: number; windowSeconds?: number }>;   // one per measure with a total
    uses?: { total: number; windowSeconds?: number };                                       // limits.uses: this call is one use
    /** Count it even if it does not fit: a call beyond the mandate that a person approved and that ran (D10). */
    beyond?: boolean;
    /** For tests. The shared stores (SQL, Redis) use the clock of the database, as the claims do (audit B-18). */
    at?: Date;
  }): Promise<
    | { ok: true; token: string; usage: Usage }
    | { ok: false; usage: Usage; over: { measure?: string; uses?: true; needs: number } }
  >;
  /** After the call: counted (it ran or may have) or released (it never started). Idempotent. */
  settle(token: string, how: 'counted' | 'released'): Promise<void>;
  /** For the operator: what was reserved and never settled, and an explicit release, which the audit records. */
  pending(mandateId: string): Promise<Array<{ token: string; key: string; at: string }>>;
  release(token: string, by: { id: string; reason: string }): Promise<void>;
}
/** Uses apart from the measures: a measure may be called "uses" in a credential already issued. */
type Usage = { measures: Array<{ name: string; used: number; total: number }>; uses?: { used: number; total: number } };
```

## 3. Lo que no hace

- **No guarda el total en el emisor.** Un monedero o un banco que lleve la cuenta (y la firme) es otro modelo, con otro adaptador. Aquí el estado lo guarda el operador, y la garantía es la de su almacén (D12).
- **No usa calendario.** No hay «por día natural» ni «por mes» (D2). Si aparece un caso real, se especifica aparte.
- **No deshace nada.** Liberar una reserva no revierte un efecto. Ante la duda se cuenta (D6).
- **No reparte un total entre varios apoderamientos.** Cada `id` tiene su propio total. Uno nuevo empieza de cero, y eso lo decide quien lo emite.
- **No cambia los topes por operación.** `max` sigue igual que en SPEC-0045.
- **No cubre lo que no es crítico** (SPEC-0045 D11). Un contador de correos por hora de un agente de soporte sigue siendo lógica del operador.

## 4. Fases

| Fase | Contenido | Hecha cuando |
|---|---|---|
| **F0** | Esta especificación, revisada por el autor, con las preguntas de §5 cerradas. | Revisada. |
| **F1** | En `core`, en tres partes revisables: **F1a**, `UsageStore`, `MemoryUsageStore`, `FileUsageStore` y la batería `usageStoreConformance` en `agent-core/testing`, sin tocar el motor; **F1b**, el gancho `settle` en `PolicyDecision`, `ToolCall.preview`, su llamada desde el motor, el servidor MCP y los pasos de flow, y el reparto en la composición; **F1c**, `total` y `window` en `Mandate.limits.measures` (una medida con solo `total` es válida; sin `max` ni `total`, no), `Mandate.limits.uses` y `mandatePolicy({ usage })`. | Cien llamadas simultáneas de 1 contra un total de 10 dejan pasar exactamente 10, también repartidas entre dos objetos sobre el mismo archivo. Dos claves distintas cuentan dos veces y la misma, una. Las comprobaciones que no ejecutan dejan cero reservas pendientes. Una llamada que falla cuenta y una denegada por otra política no cuenta. Un reintento con la misma clave no cuenta dos veces. La ventana deja de contar lo que sale de ella. Un total sin `usage` y un total en un apoderamiento sin agente quedan fuera del alcance. Una reserva de un proceso muerto sigue contando. Y las pruebas fallan si se quita la atomicidad. |
| **F2** | El paquete nuevo `@backendkit-labs/agent-usage` (D4): `SqlUsageStore` (SQLite y Postgres) y `RedisUsageStore`, pasando la batería. | La batería pasa contra Postgres y Redis reales en CI. Dos procesos con el mismo almacén no superan el total. El paquete no instala ningún driver. |
| **F3** | En `agent-mandates`: perfil `vct` 3 (D11), `issueMandate` y el kit de adaptadores con `total`, `window` y `uses`. | Un verificador de hoy rechaza una credencial del perfil 3. Una del 3 con una clave desconocida en una medida se rechaza. Una del 2 sigue igual. |
| **F4** | Documentación (gobernanza, con ejemplos de varios dominios) y un ejemplo con un total que no es dinero (borrados por día) y otro de importe. | El ejemplo supera su total y la llamada siguiente pregunta a una persona; sus pruebas fallan si se quita el `usage`. |

## 5. Preguntas abiertas

Todas respondidas por el autor el 2026-11-29:

1. ~~¿Cuenta una llamada fuera del apoderamiento que aprobó una persona?~~ **Sí** (D10).
2. ~~¿Ventana deslizante o solo la vida del apoderamiento?~~ **Las dos**, con la ventana en cubos de un minuto (D2).
3. ~~¿Dónde viven `SqlUsageStore` y `RedisUsageStore`?~~ **En un paquete nuevo, `@backendkit-labs/agent-usage`**, sin dependencia de driver (D4). Se descartó meterlos en `agent-flow-sql` y `agent-flow-queue`: el segundo arrastra BullMQ, y los dos obligarían a instalar un paquete de flows para algo que no lo es.
4. ~~¿`calls` como medida reservada?~~ **No: `limits.uses: { total, window? }` aparte** (D3). Reservar `calls` cambiaría el sentido de credenciales ya emitidas que usan ese nombre, y un tope por operación de usos no tiene sentido.
5. ~~¿Exigir el apoderamiento atado a un agente cuando hay totales?~~ **Sí** (D12).

## 6. Registro

- **2026-11-29, borrador.** Escrito tras la auditoría B-13 y la unificación del importe como medida (`agent-core` 0.49.22, `agent-mandates` 0.1.8). Pendiente de F0.
- **2026-11-29, preguntas 1 a 5 respondidas por el autor.**
  - **1, 2 y 5:** aceptadas con la propuesta.
  - **3:** un paquete nuevo, `agent-usage`, en lugar de subpaths en los paquetes de flows.
  - **4:** `limits.uses` aparte, en lugar de la medida reservada `calls`.
  - **Cambios en las decisiones:** D2, D3, D4, D10, D11, D12 y D13, el ejemplo, el contrato y las fases F1 a F3.
  - **Pendiente:** la aprobación final de F0.
- **2026-11-29, F0 aprobada por el autor.** Antes de implementar se ajustaron cuatro cosas, tras revisar el código:
  - **D7, el gancho `settle`:** lo puede llevar cualquier decisión; lo liquida quien ejecuta, una vez y en un `finally`, también en los pasos de herramienta de un flow; la composición lo reparte a todas las decisiones; y las comprobaciones que no ejecutan pasan `ToolCall.preview` para no reservar.
  - **D8, la clave:** es la misma clave de idempotencia que recibe la herramienta, nunca un hash de los argumentos (la lección de C-04).
  - **El contrato:**
    - `reserve` acepta `beyond`, para contar lo que una persona aprobó por encima del apoderamiento (D10);
    - `at` es opcional, porque los almacenes compartidos usan el reloj de la base de datos (B-18);
    - los usos van aparte de las medidas en `Usage`;
    - hay `release` para el operador.
  - **F1 en tres partes:** F1a (almacenes), F1b (gancho) y F1c (apoderamiento).
- **2026-11-29, F1 implementada en `agent-core`, sin publicar.**
  - **F1a:** `UsageStore`, `MemoryUsageStore`, `FileUsageStore` y la batería `usageStoreConformance`, con 14 casos; los dos almacenes la pasan, con dos objetos sobre el mismo archivo. Quitar el lock o la atomicidad rompe los casos de concurrencia.
  - **F1b:** el gancho `settle` en el motor, el servidor MCP y los pasos de flow; el reparto en `combineDecisions`; y `preview` en el listado de `tool_search` y en las comprobaciones de aprobador. 16 pruebas; liquidar solo la decisión ganadora, o ignorar si la herramienta empezó, las rompe.
  - **F1c:** `total`, `window` y `uses` en el apoderamiento y `mandatePolicy({ usage })`. 20 pruebas de punta a punta con un motor real, entre ellas dos motores sobre un mismo archivo que no superan el total. Cuatro mutaciones las rompen: contar lo que no empezó, no contar lo aprobado por encima, reservar en una vista previa y una clave que no es la de la herramienta.
  - **Detalles de la implementación:**
    - el uso va dentro de `AuditMandate` (`mandate.usage`) y no en un campo aparte;
    - la liquidación (`settled`) de D13 queda fuera, porque la auditoría ya dice si la llamada empezó (`outcome`);
    - `mandateCovers` conserva su forma pública y los valores medidos van por una función interna;
    - una llamada del servidor MCP se identifica por su petición, porque las herramientas MCP no reciben clave de idempotencia.
- **2026-11-29, método nuevo («avanzar solo sobre terreno verificado»): F1 y F3 forman el primer corte vertical.** F1 sola no se podía usar: el verificador de referencia rechazaba una credencial con totales. Por eso no se mergea sin F3.
  - **Escenario**, definido antes de escribir código y ejecutado con `agent-core` y `agent-mandates` instalados desde sus tarballs en una carpeta limpia:
    1. una credencial firmada con `uses` total 2 y `amount` total 100 EUR deja pasar dos pagos de 40 y rechaza el tercero;
    2. dos procesos sobre el mismo archivo de uso, con `uses` total 3, no superan el total;
    3. el `agent-mandates` 0.1.8 publicado rechaza esa credencial.
  - **Antes del cambio:** fallaron el 1 y el 2; el 3 ya se cumplía.
  - **Después:** los tres se cumplen (2 + 1 = 3 en el escenario 2).
  - **F3:** 8 pruebas nuevas en `agent-mandates`, 99 en total. Las rompen dos mutaciones: desactivar el perfil 3 en el verificador y que el emisor no lo elija.
  - **Un fallo atrapado por las pruebas antes de publicar:** la primera versión de `readMeasures` sacaba `total` de las claves desconocidas en el perfil 2, y así un total se aceptaba y se perdía en silencio. Corregido, con su prueba.
- **2026-11-29, F2 primer corte: `@backendkit-labs/agent-usage` con `SqliteUsageStore` y `PostgresUsageStore`, sin publicar.** F2 se parte en dos cortes verticales, cada uno usable por sí solo: SQL ahora y Redis después.
  - **Escenario**, definido antes del código:
    1. la batería de `core` pasa contra SQLite (`node:sqlite` y `better-sqlite3`) y contra un Postgres real con pools de 10 conexiones;
    2. cuatro procesos que reservan 10 usos cada uno contra un total de 7, sobre un mismo archivo SQLite y sobre un mismo Postgres, dejan pasar exactamente 7;
    3. instalado desde el tarball junto a los paquetes publicados, `npm ls pg better-sqlite3 ioredis` sale vacío, y dos procesos con un motor real y una credencial firmada de `uses` total 3 ejecutan 3 pagos de 6 intentos. Con un almacén en memoria por proceso se ejecutan 6.
  - **Mutaciones que rompen las pruebas:**
    - quitar el lock del mandato en Postgres;
    - contar lo liberado;
    - quitar la ventana o correrla un minuto;
    - no buscar la misma clave;
    - reservar fuera de una transacción;
    - usar el reloj del proceso en Postgres.
  - **Detalles de la implementación:**
    - en Postgres, las reservas de un mismo mandato toman `pg_advisory_xact_lock`; en SQLite basta `BEGIN IMMEDIATE`;
    - la misma clave es una sola reserva gracias a un índice único parcial (`WHERE status <> 'released'`);
    - la validación de las peticiones es una copia de la de `core`, y la batería mantiene las dos iguales;
    - `schema` solo existe en Postgres.
  - **Pruebas de Postgres:** `REQUIRE_POSTGRES` hace que fallen en lugar de saltarse si falta `TEST_POSTGRES_URL`. La CI lo activa.
  - **Verificación independiente: PASS**, con una brecha media: una ventana con fracciones de milisegundo, o enorme, hacía fallar a Postgres. Se corrigió redondeando el límite hacia abajo y acotándolo, con su prueba.
  - **Tres brechas menores, cerradas en el contrato** para que valgan en todos los almacenes:
    - `mandateId` y `key` tienen como máximo 512 bytes y no pueden llevar NUL, para no superar el tamaño de fila de un índice de Postgres;
    - el quién y el por qué de `release` tampoco pueden llevar NUL;
    - `pending` lista por orden de reserva: en SQL lo da un número de secuencia por mandato, asignado bajo el lock.
  - Tienen dos casos nuevos en la batería. Las 6 mutaciones los rompen.
- **2026-11-29, F2 segundo corte: `RedisUsageStore`, sin publicar.**
  - **Escenario**, definido antes del código:
    1. la batería pasa contra un Redis real, con un cliente por almacén;
    2. cuatro procesos que reservan 10 usos cada uno contra un total de 7 dejan pasar exactamente 7;
    3. una reserva sin `at` usa el reloj de Redis (`TIME`), no el del proceso;
    4. desde el tarball no se instala ningún driver, y dos procesos con un motor real y `uses` total 3 ejecutan 3 de 6 intentos. El control en memoria ejecuta 6.
  - **Detalles de la implementación:**
    - la reserva y la liquidación son scripts Lua;
    - las claves de un mandato llevan el mismo hash tag (el id en base64url), así que funciona en Redis Cluster;
    - los totales de toda la vida se llevan como sumas acumuladas, y las ventanas leen solo las reservas que caen dentro;
    - el token lleva el mandato, así que `settle` sabe dónde buscar sin una clave más.
  - **Mutaciones:** las nueve rompen las pruebas.
    - Hubo dos que no las rompían al principio:
      - **no devolver el uso al liberar:** la batería no tenía ese caso para ningún almacén. Se añadió a la batería de `core`;
      - **no quitarlo de la cola de pendientes:** era equivalente, porque `pending` también filtraba por estado. Se quitó el filtro redundante, y ahora la cola es la única fuente.
- **2026-11-29, medidas exactas (decisión del autor: la opción B).**
  - **El problema:** la verificación de #391 mostró que, con coma flotante, una llamada que cae justo en el total podía pasar en un almacén y rechazarse en otro. Once reservas de 0.07 y luego 4.23 contra un total de 5 pasaban en Redis y en SQLite, y en memoria se rechazaban.
  - **La decisión:**
    - todas las medidas se cuentan en millonésimas enteras, en `core`, SQL y Redis;
    - un valor más fino que una millonésima cuenta hacia arriba y un total hacia abajo;
    - un valor o un total por encima de 9 007 199 254 se rechaza: es lo máximo que se puede contar exacto, porque en Lua todas las cuentas son en coma flotante.
  - **Escenario**, ejecutado con los tarballs y un motor real: un apoderamiento con `amount` total 0.30 EUR y tres procesos seguidos que pagan 0.10, 0.20 y 0.01.
    - Con el `agent-core` 0.49.23 publicado se rechazaba el de 0.20.
    - Con el cambio pasan 0.10 y 0.20, y se rechaza 0.01 («0.3 used»), igual con `FileUsageStore`, Postgres y Redis.
  - **Pruebas:** tres casos nuevos en la batería. Nueve mutaciones los rompen: sin tolerancia al ruido de la coma flotante, el total hacia arriba, el valor hacia abajo, sin tope, y guardar el valor crudo en SQL o en Redis.
  - **Verificación independiente: FAIL**, aunque el escenario pasaba entero y un diferencial aleatorio de 499 operaciones sobre los cinco almacenes no dio ninguna discrepancia. Huecos cerrados:
    - **Una tolerancia demasiado ancha:** con un margen de `|x|·1e-12`, a partir de unas 500 000 unidades una fracción real se tomaba por ruido (500000.0000004 cabía en 500000). Ahora el margen es proporcional a unos pocos ulps. Se comprobó con un millón de decimales aleatorios hasta el tope, sin ningún fallo, y hay un caso de magnitud grande en la batería.
    - **La batería no detectaba un almacén que guardaba menos de lo que comprobaba:** un caso nuevo acumula reservas de menos de una millonésima y lee lo usado.
    - **`node:sqlite` lanzaba una excepción con sumas por encima de 2^53**, posibles con `beyond`: ahora la suma se lee como número de coma flotante. Caso nuevo en la batería.
    - **El `max` por llamada seguía en coma flotante:** ahora también se compara en millonésimas.
    - **El tope (aceptado al elegir B):** `issueMandate` rechaza al emitir un total que lo supera. El CHANGELOG lo marca como cambio que rompe. Los usos son un conteo y no tienen tope.
  - **Segunda ronda de verificación: FAIL.** La nueva tolerancia, proporcional a unos pocos ulps, sigue sin acertar por encima de unos 3e8. Ahí ya supera media millonésima, así que redondea al más cercano y pierde la dirección. Pasaba en los cinco almacenes, y en el sentido inseguro: 300000000.0000004 cabía en un total de 300000000.
    - **Cambio de método:** sin multiplicar y sin tolerancia. El valor se lee como su decimal más corto (`String(value)`, que es lo que se escribió), y las millonésimas se cuentan con aritmética entera sobre sus dígitos. Es exacto y respeta la dirección en cualquier magnitud.
      - Se comprobó con un millón de decimales exactos y 198 233 valores con más de seis decimales: ningún fallo.
      - Consecuencia, documentada: una suma que hace el que llama en coma flotante (0.1 + 0.2 = 0.30000000000000004) cuenta como 0.300001. Las reservas sueltas de 0.1 y 0.2 suman 0.3 exacto dentro del almacén.
    - **Batería:** casos en 3e8, 1e9 y 3e9, en las dos direcciones. Ocho mutaciones (las dos copias de la función por cuatro maneras) los rompen: volver a multiplicar con tolerancia, no contar la última millonésima, redondear al más cercano e ignorar el exponente.
  - **Tercera ronda de verificación: FAIL.** La lectura decimal se dio por buena: 907 768 comprobaciones contra un oráculo exacto, las mutaciones fallan y el escenario sale bien desde los tarballs. Pero se encontraron dos fallos al buscar el mismo patrón en otros sitios:
    - **Una regresión del `max` por llamada:** pasaba por `toMillionths`, y el `max` no está acotado al tope. Perdía exactitud en magnitudes grandes, y desde 1.8e302 los dos lados eran `Infinity`, así que una llamada de 1e308 quedaba cubierta con un `max` de 1e303. Ahora se compara con `millionthsExact`, en BigInt, exacto en cualquier magnitud. Tiene tests en 9e9, 1e12, 1e303 y `Number.MAX_VALUE`.
    - **«Exacto hasta el tope» era falso:** por encima de 2^33 un double no puede llevar seis decimales. El tope baja de 9 007 199 254 a 8 589 934 592 (2^33), y en todo ese rango lo escrito es lo contado.
    - **Oráculo independiente:** 300 000 casos de 1e-320 a 1e300 sin ningún fallo, y 300 000 decimales de seis cifras por debajo del tope, todos exactos. Cinco mutaciones rompen las pruebas.
- **2026-11-30, F4: documentación y ejemplo.**
  - **La guía «Cap a mandate in total»** tiene dos dominios: tres borrados al día (`limits.uses` con ventana de un día) y 1000 EUR al mes (la medida `amount` con `total`, `window` y `max`).
    - Sus bloques los compila y los **ejecuta** el CI (`scripts/check-doc-snippets.mjs`), que comprueba lo que imprimen: «deleted 3 of 5; a person was asked 2 times» y «paid 400 + 500 + 200 + 10 = 1110 EUR; the CFO was asked 2 times».
    - Incluye una prueba con `node:assert`.
    - **Mutación:** al quitar el `usage` de la política, fallan la prueba y la salida de los pagos.
  - **Afirmaciones desactualizadas** («el tope es solo por operación», «los contadores son tuyos»), corregidas en cuatro sitios:
    - `concepts/mandates`, que además gana una sección «Up to N in total» y una columna de totales en la tabla de dominios;
    - `concepts/governance`;
    - la guía sin Steward;
    - el README de `agent-mandates`.
  - **La página del paquete `agent-usage`** entra en el orden de la web.
