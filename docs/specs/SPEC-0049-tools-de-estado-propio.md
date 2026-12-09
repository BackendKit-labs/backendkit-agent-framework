# SPEC-0049: tools que solo escriben el estado propio del agente (`ownState`)

**Fecha:** 2026-12-09
**Estado:** **F0 aprobada** por el autor (2026-12-09), con las dos propuestas de §6: corre sin nadie a quien preguntar; el nombre es `ownState`. F1 implementada (core + sandbox, #439). F2 implementada (coding). Pendiente el release.
**Origen:** el diseño del ejemplo `conversational-agent` (agent-framework-examples, `docs/ALCANCE.md` H8). Para que un agente recuerde al contacto sin pedir aprobación en cada escritura, el ejemplo tenía que reemplazar entera la política del framework.
**Depende de:** [ADR-0009](../adr/0009-lo-declarado-decide-el-efecto.md) (lo declarado decide el efecto), `governance/policy.ts`, `engine/ApprovalGate.ts`, `agent-memory/tools.ts`, `agent-sandbox`.
**Tipo de cambio:**
- **`core`:** un hecho nuevo de tool y un cambio del comportamiento por defecto (minor).
- **`agent-coding`:** sus tools de estado propio declaran el hecho.

## 1. Problema

ADR-0009 define tres niveles por lo que la tool declara:

| Nivel | Hecho | Política por defecto |
|---|---|---|
| Lectura | `readOnly` | corre |
| Efecto | nada | pregunta |
| Irreversible | `destructive` | pregunta, y solo a una persona |

`memory_remember` y `memory_save_knowledge` no encajan. Escriben, pero solo en la memoria del propio agente: no tocan nada de fuera ni son irreversibles. Hoy caen en «efecto», con estas consecuencias:

- **Con aprobador o `approvals`:** cada recuerdo pide aprobación.
- **Sin nadie a quien preguntar:** la llamada se rechaza (`ungoverned`, `AgentEngine` ~2169), salvo con `allowUngovernedTools: true`.
- **Para relajarlo hay que reemplazar la política entera.** Componer políticas (`policy: [a, b]`) solo endurece (deny > ask > allow), así que añadir una no puede permitir lo que la del framework pregunta. Quien la reemplaza tiene que cubrir todas las tools, y un olvido deja una tool sin control.

El concepto ya existe, pero solo dentro del sandbox, como lista de nombres: `ownStateTools` (ADR-0009 regla 3), que coding rellena con `CODING_OWN_STATE_TOOLS`. Fuera del sandbox core no lo conoce.

## 2. Propuesta

Un cuarto nivel en ADR-0009, declarado por la tool:

| Nivel | Hecho | Aprobación | «Aprobar todo» | Sin nadie a quien preguntar | Sandbox `read-only` |
|---|---|---|---|---|---|
| Estado propio | `ownState: true` | nunca pregunta | n/a | corre | corre |

**Qué significa:** la tool solo escribe almacenes del propio agente (su memoria, su sesión), dentro del proceso. No tiene efecto fuera ni sobre otros.

### 2.1 Declararlo
- `ToolDefinition.ownState?: boolean` y la misma opción en `defineTool`.
- `defineTool` rechaza `ownState` junto con `readOnly` o con `destructive`: los niveles son excluyentes.
- `ownState` no implica `concurrencySafe`, porque escribe.
- Lo declaran `memory_remember` y `memory_save_knowledge` (`agent-memory/tools.ts`).

### 2.2 Todo camino que juzga el efecto lo aplica igual (ADR-0009 regla 5)
- **`defaultToolPolicy`:** `ownState` → allow. `declaredAskPolicy` sigue compuesta siempre, así que un `alwaysAsk` de la tool sigue preguntando.
- **`ApprovalGate`**, el camino antiguo con `onToolApproval`:
  - sin aprobador, corre en lugar de `ungoverned`;
  - con aprobador, no pregunta.
- **Sandbox:**
  - `SandboxToolFacts` y `toolFacts()` (`AgentEngine` ~274) llevan `ownState`;
  - `kindOf` lo trata como `own-state`;
  - `writeTools` sigue ganando: una tool listada ahí se rechaza en `read-only` aunque declare `ownState`, igual que con `readOnly`;
  - la lista `ownStateTools` se mantiene para tools que no declaran el hecho.

  **Herencia:** `inherit.ts` comprueba la lista, no el hecho. Un hijo no puede impedir que corra una tool que declara `ownState`, igual que hoy no puede impedirlo con una `readOnly`. Es coherente con ADR-0009: quien declara el hecho es el código de la tool, y eso es confianza de dependencia. Para impedirla queda `writeTools`.

### 2.3 Dónde NO cuenta
- **Servidor de tools directo (`createToolServer`):** una tool `ownState` sigue exigiendo `authorize` o `policy`. Quien llama desde fuera escribiría en la memoria del agente servidor: para él no es estado propio.
- **Cliente MCP:** ni las anotaciones del servidor ni `toolFacts` pueden declarar `ownState`. Una tool remota no escribe el almacén del agente local, y un servidor no puede rebajar sus tools a este nivel (regla 4).

### 2.4 Mismo patrón en coding
Las tools de `CODING_OWN_STATE_TOOLS` que escriben solo el almacén del agente (`save_context`, `save_audit`, `update_session`, `save_learning`, `save_user_preference`) declaran `ownState`.
- `job_kill` no lo declara, porque mata un proceso: se queda solo en la lista.
- La lista se mantiene, porque el sandbox de coding la sigue usando para `job_kill` y para versiones anteriores de core.

## 3. Riesgo que cambia, y qué hacer con él

Hoy, preguntar en cada escritura de memoria protege por accidente contra el **envenenamiento de memoria**. Un texto que alguien mete en la conversación (o en el resultado de una tool) puede acabar guardado, y lo guardado vuelve al prompt en runs posteriores.

- **Memoria por usuario** (el ejemplo: un `MemorySystem` por contacto): el contacto solo puede envenenar su propia memoria. Es el mismo riesgo que ya tiene su historial.
- **Memoria compartida entre usuarios:** lo que planta un usuario puede recuperarlo el run de otro. Con este cambio deja de preguntarse.

**Qué hace la spec al respecto:**
- La guía de gobernanza y la de memoria lo dicen.
- Una memoria compartida entre usuarios endurece componiendo una política. Ahora sí basta con añadirla, porque solo endurece:

  ```ts
  const askOwnState: ToolPolicy = {
      decide: (_p, call) => call.tool.ownState ? { effect: 'ask', reason: 'shared memory' } : { effect: 'allow' },
  };
  createBaseEngine({ /* … */ policy: [defaultToolPolicy, askOwnState] });
  ```
- Esta spec no filtra qué se guarda. Validar el contenido antes de guardarlo queda fuera.

## 4. Qué NO hace
- No verifica que una tool que declara `ownState` escriba solo su estado. Igual que con `readOnly`, es confianza en el código (ADR-0009).
- No cambia `readOnly` ni `destructive`.
- No da memoria por usuario: eso lo monta quien construye el agente.

## 5. Fases

### F0: aprobación de esta spec

### F1: core
- **Escenario** (script con el paquete instalado desde tarball y DeepSeek en vivo), un engine con memoria y un `approver` que registra lo que le preguntan; se pide al agente que recuerde un dato:
  - **Hoy:** el aprobador recibe `memory_remember`. Sin aprobador, la llamada se rechaza con `ungoverned`.
  - **Después:** `memory_remember` corre sin preguntar, con aprobador y sin él, y el dato queda en la memoria. Además:
    - una tool sin hechos sigue preguntando;
    - una `destructive` sigue pidiendo a una persona;
    - una `ownState` con `alwaysAsk` que devuelve true pregunta.
- **Tests:**
  - `defaultToolPolicy`;
  - `ApprovalGate`, en las dos ramas;
  - `defineTool`, que rechaza las combinaciones excluyentes;
  - sandbox `kindOf` con el hecho y con `writeTools`;
  - `createToolServer`, que sigue exigiendo `authorize`;
  - MCP, donde `toolFacts` no acepta `ownState`.
- **Mutación:** quitar la rama `ownState` de cada camino, uno por uno, y ver fallar su test.
- **Docs:**
  - registro en ADR-0009 (cuarto nivel);
  - guía de gobernanza, guía de memoria y REFERENCE;
  - entrada en la guía de migración: lo que antes preguntaba o se rechazaba ahora corre.

### F2: coding
- Sus tools de estado propio declaran el hecho (§2.4).
- Rango de core en coding.
- **Escenario:** con el sandbox en `read-only` y sin lista, `save_context` corre. `job_kill` corre solo por la lista.

### Release
- core minor, coding patch.
- Lo publica el autor.

## 6. Preguntas para F0
1. **Sin nadie a quien preguntar, ¿`ownState` corre?** Propuesta: sí. Es lo que hace hoy el sandbox en `read-only`, y un agente sin gobernanza podría recordar.
2. **¿El nombre del hecho?** Propuesta: `ownState`, el que ya usan el sandbox y ADR-0009.
