# ADR-0009: lo que una tool declara decide su efecto; lo no declarado tiene efecto

**Fecha:** 2026-11-26
**Estado:** Aceptado
**Spec:** [SPEC-0006](../specs/SPEC-0006-agent-sandbox.md) §7 (sandbox), [SPEC-0011](../specs/SPEC-0011-mcp-server-tools-directas.md) §2.2 (servidor de tools)

## Contexto

Cada control del framework necesita saber si una tool cambia algo: el aprobador (¿se pregunta?, ¿lo cubre "aprobar todo"?), el sandbox en `read-only` (¿se deja correr?), el servidor de tools (¿hace falta `authorize`?) y el cliente MCP (¿se cree al servidor?). Hasta v0.50.19 cada uno lo decidía distinto:

- El sandbox en `read-only` juzgaba por **nombre**: rechazaba solo lo listado en `writeTools`, vacío por defecto. Una tool `destructive` (pagar), una MCP o una propia sin declarar corría igual.
- El cliente MCP copiaba las anotaciones del servidor con `trustAnnotations`, y un servidor podía rebajar una tool de pago a `readOnlyHint: true`.
- El servidor de tools exige `authorize` solo a `destructive`: una tool que escribe y no lo declara queda expuesta.

## Decisión

**El efecto de una tool lo deciden los hechos que declara (`readOnly`, `destructive`), y lo que no se declara cuenta como efecto.** Tres niveles, los mismos en todos los controles:

| Nivel | Declaración | Aprobación | "Aprobar todo" | Sandbox `read-only` |
|---|---|---|---|---|
| Lectura | `readOnly: true` | nunca pregunta | n/a | corre |
| Efecto | `readOnly: false` o nada | pregunta | lo cubre | se rechaza |
| Irreversible | `destructive: true` | solo una persona | **nunca** lo cubre | se rechaza |

1. **Lo no declarado tiene efecto.** Olvidar un hecho pregunta de más, nunca de menos.
2. **`destructive` se reserva a lo irreversible desde fuera** (pagar, enviar, borrar). Escribir un archivo del workspace es efecto, no irreversible.
3. **Las excepciones son explícitas:** `ownStateTools` en el sandbox (tools que solo escriben el estado propio del agente) y `writeTools` como refuerzo (rechaza aunque declare `readOnly`).
4. **Lo que dice otro es una afirmación.** Las anotaciones de un servidor MCP no se creen salvo `trustAnnotations`; los hechos locales (`toolFacts`) ganan siempre; `pinnedTools` deja fuera una tool cuya definición cambió.
5. **Todo camino que sirve una tool aplica los niveles.** El servidor de tools exige `authorize` o `policy` para todo lo que no sea `readOnly: true` (auditoría 2026-11-26, B-07).

## Consecuencias

### Positivas
- Una sola regla para aprobación, sandbox, servidor y cliente MCP: se revisa un sitio, no cuatro.
- Una tool nueva, o de un tercero, empieza preguntando.

### Negativas / trade-offs
- Cambio de comportamiento: tools que corrían en `read-only` o sin `authorize` ahora se rechazan o exigen configuración. Hay que declarar los hechos.
- El framework no verifica que una tool haga lo que declara. Para una tool local quien declara es quien escribe el código que corre en el proceso: es confianza de dependencia y se resuelve revisando código.

## Alternativas consideradas
- **Juzgar por nombre (`writeTools`).** Rechazada: deja pasar todo lo que no se listó, que es lo nuevo y lo de terceros.
- **Marcar toda escritura como `destructive`.** Rechazada por el usuario: un agente de código pediría permiso a una persona por cada archivo, y "aprobar todo" dejaría de servir.
- **Creer las anotaciones del servidor MCP por defecto.** Rechazada: un servidor podría rebajar sus propias tools.

## Registro

- **2026-12-09, un solo camino de aprobación ([SPEC-0050](../specs/SPEC-0050-un-solo-camino-de-aprobacion.md)).** `ApprovalGate` desaparece: cada llamada pasa por las políticas y el aprobador.
  - **Solo `onToolApproval`:** el callback es el aprobador, con la vista previa y los textos de siempre.
  - **Con un sandbox que decide la aprobación y sin `policy` propia:** el sandbox dice qué pregunta (`sandboxDeferringPolicy`).
  - **Sin nadie a quien preguntar:** el mismo rechazo de siempre.
  - **Cambios:**
    - con un sandbox y sin aprobador, lo que necesita una persona se rechaza (antes corría). Es `destructive` si el sandbox no pide aprobación, y con cualquier preset una llamada marcada con `alwaysAsk`, también en una tool `readOnly`;
    - en el camino de políticas, una comprobación que no se puede hacer pregunta a una persona (ADR-0010): un `alwaysAsk` que lanza error (antes denegaba), uno que no devuelve un booleano o unos argumentos que no se pueden leer (antes pasaban);
    - un sandbox sin respuesta para una tool (`approvalFor` devuelve `undefined`) deja decidir a los hechos de la tool.

- **2026-12-09, un cuarto nivel: estado propio ([SPEC-0049](../specs/SPEC-0049-tools-de-estado-propio.md)).** Una tool que solo escribe el estado del propio agente, en el proceso (su memoria, su sesión), declara `ownState: true`.
  - Nunca pregunta, y corre aunque no haya nadie a quien preguntar.
  - En el sandbox `read-only` corre, igual que lo listado en `ownStateTools`. `writeTools` sigue ganando.
  - Excluye `readOnly` y `destructive`.
  - Lo declaran `memory_remember` y `memory_save_knowledge`. Antes, recordar algo pedía aprobación en cada escritura, o se rechazaba si no había nadie a quien preguntar. Para relajarlo había que reemplazar la política entera, porque componer políticas solo endurece.
  - Sin nadie a quien preguntar, una llamada que la tool marca con `alwaysAsk` se rechaza, sea `ownState` o `readOnly`. Antes, una `readOnly` marcada corría.
  - **No cuenta** en el servidor de tools directo, que sigue exigiendo `authorize`, ni en MCP: `toolFacts` lo rechaza y no hay anotación que lo traiga.
  - **Coste:** con una memoria compartida entre usuarios, lo que guarda uno puede recuperarlo el run de otro. La solución es una memoria por usuario, o añadir una política que pregunte por `ownState`.

- **2026-11-28, el camino antiguo de aprobación también sigue los tres niveles.** `ApprovalGate` (`onToolApproval` sin `policy`, `approver` ni `approvals`) preguntaba solo por `readOnly: false`: una tool sin declarar corría sin preguntar, y una `destructive` dejaba de preguntar tras "aprobar todo". Ahora pregunta por todo lo que no sea `readOnly: true`, y lo `destructive` pregunta siempre. Con una política de sandbox, decide el sandbox como antes.
