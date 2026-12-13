# SPEC-0052: la memoria es de un sujeto, no de un engine

**Fecha:** 2026-12-12
**Estado:** **F0 aprobada** por el autor (2026-12-12), con las propuestas de §5. F1 implementada (#447). F2 implementada.
**ADR:** [ADR-0012](../adr/0012-la-memoria-es-de-un-sujeto.md) (opción A: una fábrica de memoria por sujeto).
**Depende de:** `packages/core/src/agent-memory`, `createBaseEngine({ memorySystem, memoryRetrieval })` (SPEC-0048), `ownState` (SPEC-0049).

## 1. Cómo está hoy

| Pieza | Hoy | Problema |
|---|---|---|
| Memoria del engine | `createBaseEngine({ memorySystem })`: una instancia fija (`createBaseEngine.ts` ~271) | Todo lo que el engine hace, para quien sea, va a la misma memoria |
| Tools de memoria | `memorySystem.getTools()` se registran una vez, atadas a esa instancia (`tools.ts`, `buildMemoryTools(episodic, semantic)`) | No pueden escribir en otra memoria |
| Recuperación | `memoryBlockFor` lee `this.opts.memorySystem` (`AgentEngine.ts` ~1268) | Igual |
| Tools del usuario | `ctx.advancedMemory` = la instancia fija (`AgentEngine.ts` ~2372) | Igual |
| Retención | `maxEpisodes` poda por relevancia; el resumen reemplaza episodios; la semántica se limita a 5 000 | Lo que no debe perderse puede perderse |
| Almacén | `MemoryStoreBackend` síncrono (`insert`, `getAll`…: `types.ts` ~31) | Ningún backend de red puede implementarlo |

Para separar sujetos hoy hay que crear un engine por sujeto.

## 2. Para quién (ADR-0012)

Los escenarios son de varios tipos de agente, no solo de chat:
- **Lote:** un agente de cobranza recorre 200 clientes cada noche con un solo engine; lo que aprende de cada cliente (una promesa de pago, una disputa) vuelve la noche siguiente solo para ese cliente.
- **Cola de incidentes:** un daemon atiende incidentes de muchos servicios; lo que sabe de un servicio no aparece al tratar otro.
- **Conversación:** un engine por contacto (por su historial), con la memoria del contacto como sujeto; un aviso programado o un proceso por lotes sobre ese contacto ve lo mismo.

## 3. Propuesta

### 3.1 El sujeto del run (F1)
- `createBaseEngine({ memorySystem })` acepta, además de una instancia, una **fábrica** `(subject: string) => MemorySystem`.
- `engine.run(input, { subject })`. Sin `subject`, el sujeto es `identity.userId`.
- **Sin sujeto y con fábrica, no hay memoria en ese run:** las tools de memoria responden con un error y la recuperación no devuelve nada. No se inventa un sujeto por defecto: mezclaría a todos en él.
- **El sujeto lo pone quien ejecuta.** Ninguna tool ni el modelo lo cambian. Los sub-agentes (`ask_agent`) heredan el del run.
- **La fábrica se llama una vez por sujeto** y el engine guarda la instancia. Si la fábrica devuelve para un sujeto una instancia que ya es de otro, el run falla: dos sujetos no comparten memoria por accidente.
- **Las tools de memoria resuelven la memoria del run en cada llamada**, no la de la construcción. Lo mismo `ctx.advancedMemory` y la recuperación (`memoryRetrieval` recibe la memoria del sujeto).
- **La auditoría lleva el sujeto** (`principal.subject`), para saber a quién se le escribió qué. Una llamada aprobada más tarde (`runApproved`) corre con el sujeto del run que la pidió, guardado en la solicitud.
- Con una instancia, como hoy: nada cambia.

### 3.2 Recuerdos fijados (F2)
- `memory_remember` acepta `pinned: true`, y el código con `episodic.remember(content, tags, { pinned: true })`.
- **Lo fijado no se poda**: ni `maxEpisodes`, ni el resumen, ni la curva de olvido lo tocan.
- **Se recupera primero**: las recuperaciones del framework ponen lo fijado del sujeto antes que lo relevante, dentro del presupuesto. Lo fijado que no cabe se dice («N recuerdos fijados más no caben»), no se calla.
- **Tope por sujeto** (`retention.maxPinned`, por defecto 20). Fijar más allá del tope es un error que la tool le devuelve al modelo; no desplaza en silencio a otro fijado.
- `episodic.unpin(id)` y la tool `memory_unpin` (la línea de un recuerdo fijado lleva su id para poder soltarlo).
- `relevanceRetrieval({ pinned: false })` los deja fuera; `noRetrieval` no pone nada, tampoco lo fijado.

### 3.3 Almacén asíncrono (F3)
- `MemoryStoreBackend` pasa a devolver promesas. `EpisodicMemory` y `SemanticMemory` pasan a ser asíncronas (`recall`, `remember`, `count`…).
- `InMemoryStore` y `JsonFileStore` se adaptan; el cerrojo entre procesos de `JsonFileStore` (0.55.1) se conserva.
- **Es una ruptura** para quien llame a `episodic.recall(...)` directamente o tenga un backend propio: se anuncia en la guía de migración. Las tools y las recuperaciones del framework no cambian para el usuario.

### 3.4 Fuera de esta spec
- Un historial por sujeto (una conversación sin un engine por contacto): otra decisión, si un consumidor lo pide.
- Backends Postgres, Redis o vectoriales: un paquete aparte (ADR-0008) cuando un ejemplo lo necesite. F3 lo hace posible.
- Lecciones por sujeto: el aprendizaje sigue por tenant y agente (SPEC-0051).
- Extracción automática de hechos de una conversación (estilo Mem0): no.

## 4. Fases y cómo se demuestra cada una

| Fase | Escenario (como un usuario, con DeepSeek en vivo y el paquete desde su tarball) | Falla hoy porque |
|---|---|---|
| **F1** | Un agente de cobranza con **un solo engine** y una fábrica JSON por cliente. Run 1 para `acme`: el cliente prometió pagar el viernes; el agente lo recuerda. Run 2 para `globex`: preguntado por promesas de pago, no ve la de `acme`. Run 3 para `acme`, en otro proceso: la ve. Los ficheros son `memory/acme/…` y `memory/globex/…` | `memorySystem` no acepta una fábrica ni `run` un sujeto: todo va a un fichero |
| **F2** | Con `maxEpisodes: 5`, se fija «alergia al maní» y se guardan 30 episodios más. La alergia sigue y aparece primera en el prompt del siguiente run. Fijar el número 21 devuelve un error al modelo | `remember` no conoce `pinned` y la poda la borra |
| **F3** | Un backend asíncrono de prueba (con latencia) pasa la misma batería que `JsonFileStore`; el escenario de F1 corre sobre él | El contrato es síncrono: no compila |

Cada fase: test que falla antes, mutación, verificador independiente, PR con Escenario/Evidencia/Mutación, guía de migración y web.

## 5. Decisiones para F0

| # | Pregunta | Propuesta |
|---|---|---|
| D1 | Sin `subject`, ¿qué sujeto? | `identity.userId`; sin él y con fábrica, **sin memoria** en ese run (no un sujeto «default») |
| D2 | ¿Puede el modelo fijar recuerdos? | **Sí**, con tope por sujeto (`maxPinned` 20) y error al pasarlo. Si solo pudiera el código, el caso «el cliente dijo que es alérgico» no se cubre |
| D3 | ¿Cuántas instancias guarda el engine? | Todas las que se piden, sin límite en F1; si un consumidor lo necesita, un tope con expulsión (las instancias JSON no tienen estado sin escribir) |
| D4 | ¿F3 en esta spec o aparte? | **En esta spec**, como última fase: sin ella, F1 no sirve en producción con varios procesos sobre una base de datos |
| D5 | Orden respecto al agente conversacional | Un paso a la vez: SPEC-0052 F1 → F2 → fase 1 del ejemplo (que ya usa la memoria por sujeto) → F3 cuando el ejemplo u otro consumidor necesite un almacén de red |
