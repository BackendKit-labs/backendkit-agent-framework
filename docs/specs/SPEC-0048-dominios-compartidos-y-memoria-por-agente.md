# SPEC-0048: qué memoria recibe cada agente (recuperación enchufable y dominios)

**Fecha:** 2026-12-08
**Estado:** **F0 aprobada** por el autor (2026-12-08). F1 implementada (contrato, tarea por agente, `defaultRetrieval`, `noRetrieval`; #436). F2 implementada (`relevanceRetrieval`, presupuesto, `combineRetrieval`). Reescrita tras su revisión: una sola receta de recuperación no sirve para muchos tipos de agentes y tareas.
**Origen:**
- el análisis de memoria del 2026-12-08: cómo sabe un agente qué tomar de la memoria;
- la pregunta de los criterios de gate con dominio, aparcada al retirar reflection (SPEC-0019 F7, #431).

**Depende de:**
- `packages/core/src/agent-memory`: `MemorySystem`, `EpisodicMemory`, `SemanticMemory`, `scoring.ts`;
- el módulo de aprendizaje (`packages/core/src/learning`, SPEC-0017 F6): sus experiencias ya llevan `domain`, y sus lecciones ya entran en el prompt por un hook propio (`lessonsFor`);
- los gates de flow (`gate.criteria: string[]`) y `complianceGate` de `agent-enterprise`.

**Tipo de cambio:**
- **en `core`:**
  - un contrato nuevo, `MemoryRetrieval`, configurable por engine y por perfil;
  - unas estrategias incluidas;
  - un dato nuevo que llega a cada agente: su tarea;
  - campos opcionales de dominio en perfiles, memoria y criterios de gate;
- **en `agent-enterprise` y `agent-coding`:** cada uno elige su estrategia y declara sus dominios.

**Objetivo:** que **quien monta el agente** decida qué memoria recibe cada agente, con los datos para decidirlo bien. El framework no impone qué entra: da el punto de enganche, los datos y unas estrategias listas. Por defecto, el comportamiento de hoy.

## 1. Problema

**Lo que hace hoy `MemorySystem.buildContextBlock`:**
- **Se calcula una vez por `run()`**, con la entrada del usuario (`AgentEngine` ~782).
- **El mismo bloque entra en el prompt de todos los agentes** (`buildSystemPrompt`, ~1247). Un subagente al que se delega «revisa la cláusula 7» recibe lo que se parece a la petición del usuario, no a su tarea, y **no hay forma de dársela**: su tarea no llega a la recuperación.
- **Siempre entran 5 episodios y 3 conocimientos**, elegidos por coincidencia de palabras (embeddings solo con `embedFn`). Da igual que se parezcan poco o que el agente no quiera memoria en el prompt.
- **Los recuerdos no dicen de quién son**: los episodios tienen `tags` libres; los conocimientos, `metadata` libre.

**Por qué no basta con una receta mejor:** cada tipo de agente necesita otra cosa.

| Agente | Qué necesita de la memoria |
|---|---|
| Equipo por dominios (enterprise: `legal`, `finanzas`) | Lo de su dominio, lo relacionado si cabe |
| Coding | Lo reciente de la sesión y del proyecto, más que lo parecido |
| Soporte | Casos parecidos, sean del dominio que sean |
| Determinista, con tools | Nada en el prompt |
| Investigador | Nada de antemano; busca él con `memory_recall` cuando lo necesita |

Una receta fija (lecciones → dominio → relacionados, con pesos) encaja en la primera fila y estorba en las demás.

## 2. Decisiones propuestas

| # | Pregunta | Propuesta |
|---|---|---|
| D1 | ¿Quién decide qué memoria entra? | **Una función de recuperación**, el contrato `MemoryRetrieval`. Se configura en el engine (`memoryRetrieval`, para todos los agentes) o en un perfil (`AgentProfile.memoryRetrieval`, que gana para ese agente). Devuelve el texto que entra en el prompt; si devuelve vacío, no entra nada. |
| D2 | ¿Qué datos recibe? | `{ agent, task, userRequest, memory, budget, signal }`:<br>- `agent`: el perfil, con sus `domains` si los tiene;<br>- `task`: lo que le toca a **este** agente (la entrada del usuario para el principal; la instrucción de la delegación para un subagente);<br>- `userRequest`: la petición original del usuario;<br>- `memory`: el `MemorySystem` (`episodic`, `semantic`);<br>- `budget`: caracteres orientativos (D6);<br>- `signal`: para abortar con el run.<br>Las lecciones aprobadas **no** van aquí: ya entran por el hook del aprendizaje y se duplicarían. |
| D3 | ¿Cuándo se llama? | Una vez por agente y tarea, al construir su prompt por primera vez (después de los hooks `beforeRun`): para el agente principal en su primer turno, para el subagente al empezar cada delegación. Excepción, para no cambiar lo de hoy: sin `memoryRetrieval` en el engine, el bloque de `defaultRetrieval` se calcula al empezar el run, antes de los hooks. Fuera de un run (`consultAgent` antes de ninguno), `defaultRetrieval` no da bloque. No en cada iteración: la tarea no cambia dentro de una delegación. Si falla, ese agente sigue sin bloque de memoria y el run continúa, como hoy (`.catch(() => '')`). |
| D4 | ¿Qué estrategias trae el framework? | Cuatro, exportadas desde `core`:<br>- **`defaultRetrieval`**: la de hoy (5 episodios y 3 conocimientos por la petición del usuario). **Es el valor por defecto**: nadie nota el cambio al actualizar.<br>- **`relevanceRetrieval({ query?, minRelevance?, budget? })`**: por relevancia con un umbral, llenando hasta el presupuesto. `query` elige contra qué se mide: `'task'` (por defecto), `'userRequest'` o `'both'`, con un peso. Usa embeddings si hay `embedFn`; si no, palabras.<br>- **`domainRetrieval({ related?, ...relevance })`**: la de `relevanceRetrieval`, filtrando por dominio (D7). Primero los dominios propios y lo común; luego los relacionados, si queda presupuesto.<br>- **`noRetrieval`**: no inyecta nada. El agente puede seguir buscando con las tools de memoria. |
| D5 | ¿Se pueden combinar? | Sí, como funciones: `combineRetrieval(a, b)` concatena los resultados dentro de un presupuesto común. Por ejemplo, un agente de coding: lo reciente de la sesión (su propia función) + `relevanceRetrieval` del conocimiento del proyecto. |
| D6 | ¿Presupuesto? | `budget` es un número de caracteres que el engine pasa a la estrategia (por defecto 4 000, configurable con `memoryBudget`). `relevanceRetrieval` lo respeta y corta por recuerdo entero; `combineRetrieval` pasa a cada una lo que queda y deja de llamar cuando se acaba, pero no recorta lo que devuelve una que lo ignore; `defaultRetrieval` no, porque es lo de hoy (5 + 3) sin cambios. Una estrategia propia lo usa como quiera: el engine no recorta su resultado. |
| D7 | ¿Dominios? | **Dato opcional; ninguna regla obligatoria.**<br>- **En el perfil:** `domains?: { own: string[]; related?: string[] }`.<br>- **En los recuerdos:** `domain` opcional en episodios y conocimientos. `memory_remember` y `memory_save_knowledge` lo rellenan solos con el primer dominio `own` del agente que llama. Sin dominio, el recuerdo es común.<br>- **Mapa de relacionados:** lo define el vertical una vez (`relatedDomains: { legal: ['finanzas'] }`, que enterprise trae hecho). El perfil puede sobrescribirlo (`related: []` para no consultar más). **Aprobado** por el autor.<br>Solo lo usan `domainRetrieval`, el aprendizaje (D8) y las estrategias propias que quieran.<br>**No es un permiso:** que un dato no llegue nunca a cierto agente es control de acceso y queda fuera (§3). |
| D8 | ¿Los criterios de gate llevan dominio? | Sí, opcional: `criteria: (string \| { text: string; domain?: string })[]`. El fallo de un criterio con dominio se registra como experiencia de ese dominio, y el aprendizaje propone la lección al agente de ese dominio. Un criterio de texto sigue como hoy (`agent`). Nada se aplica sin aprobación de una persona. |
| D9 | ¿Un agente en solitario? | Igual que cualquiera:<br>- elige estrategia o se queda con la de hoy;<br>- su `task` y su `userRequest` son lo mismo;<br>- el dominio solo filtra si comparte memoria con otros agentes;<br>- conviene declararlo igualmente: lo que guarde queda marcado y no llegará a otros dominios si mañana comparte almacén.<br>Sin vertical, no hay mapa de relacionados: solo cuenta lo que declare su perfil. |
| D10 | ¿Compatibilidad? | **Sin cambio de comportamiento por defecto:** `defaultRetrieval` es lo de hoy, y los campos de dominio son opcionales. Es un minor de `core` por la API nueva, sin ruptura. La guía explica cuándo elegir cada estrategia. |

### Ejemplos

```ts
// Equipo enterprise: cada agente, lo de su dominio parecido a su tarea
createBaseEngine({
  memorySystem,
  memoryRetrieval: domainRetrieval({ minRelevance: 0.35 }),
  relatedDomains: { legal: ['finanzas'], compras: ['finanzas', 'legal'] },
  agents: [
    { id: 'legal',    domains: { own: ['legal'] }, /* ... */ },
    { id: 'finanzas', domains: { own: ['finanzas'] }, /* ... */ },
  ],
});

// Un agente determinista sin memoria en el prompt
const conciliador = { id: 'conciliador', memoryRetrieval: noRetrieval, /* ... */ };

// Una estrategia propia: lo reciente de la sesión + lo relevante del proyecto
const coding = combineRetrieval(
  async ({ memory }) => memory.episodic.recallRecent(5).map(e => `- ${e.content}`).join('\n'),
  relevanceRetrieval({ query: 'task' }),
);
```

**Resultado en el primer ejemplo.** Delegación «revisa la cláusula 7 del contrato con Acme»:
- `legal` recibe «Acme pidió 60 días de preaviso» (de su dominio, parecido a su tarea);
- y, si cabe, «límite de gasto con Acme: 50 000 EUR» (de `finanzas`, su relacionado);
- no recibe «el deploy de ventas falló el martes».

## 3. Fuera de alcance

- Control de acceso a la memoria por agente o por usuario (que un dato nunca llegue a cierto agente).
- Jerarquía de dominios (`legal/laboral`).
- Un clasificador que ponga dominio a lo ya guardado: lo antiguo queda como común.
- Memoria por usuario en agentes servidos (aparcado aparte).
- Aplicar sola una regla aprendida de enterprise.

## 4. Preguntas del autor (todas respondidas)

1. ~~Dominios relacionados~~: **respondida** (D7). Mapa del vertical por defecto, sobrescribible por agente.
2. ~~¿Memoria por tarea por defecto?~~ **Resuelta por el enfoque:** el defecto es lo de hoy, y la tarea llega como dato. `relevanceRetrieval` y `domainRetrieval` miden contra la tarea, salvo que se configure otra cosa.
3. ~~Presupuesto (D6)~~: **respondida.** 4 000 caracteres por defecto, configurable con `memoryBudget`.
4. ~~coding~~: **respondida.** Por defecto, `combineRetrieval(lo reciente de la sesión, relevanceRetrieval)`; `embedFn` por defecto cuando el proveedor tenga embeddings (si no, palabras).
5. ~~enterprise~~: **respondida.** Sus plantillas usan `domainRetrieval` por defecto.

## 5. Fases

| Fase | Qué | Cómo se demuestra |
|---|---|---|
| F0 | Aprobación de decisiones y preguntas | El autor responde §4 |
| F1 | Contrato `MemoryRetrieval`, la tarea por agente, `defaultRetrieval` y `noRetrieval` (D1–D3, D4 parcial) | **Escenario:** un subagente con una estrategia propia recibe su `task` (la instrucción de la delegación), no la petición del usuario. Sin estrategia, el prompt es idéntico al de hoy. Con `noRetrieval` no entra bloque. **En master falla:** la tarea del subagente no llega a ninguna parte |
| F2 | `relevanceRetrieval`, presupuesto y `combineRetrieval` (D4–D6) | **Escenario en vivo con DeepSeek:** 300 recuerdos. El subagente recibe solo lo que supera el umbral, sin pasar del presupuesto. Su respuesta usa el dato de su tarea que con `defaultRetrieval` no le llegaba |
| F3 | Dominios en perfil, memoria y tools, y `domainRetrieval` (D7) | **Escenario:** un agente `legal` guarda con `domain: 'legal'` sin que el modelo lo diga. Con `domainRetrieval`, `finanzas` no recibe recuerdos de `legal` |
| F4 | Criterios de gate con dominio (D8) | **Escenario:** un criterio `{ text, domain: 'legal' }` que falla 3 veces propone la lección al agente `legal` |
| F5 | Estrategias de enterprise y coding, docs y guía | **Plantillas:** la de enterprise usa `domainRetrieval` y la de coding su combinación. La guía explica cuándo usar cada estrategia |
