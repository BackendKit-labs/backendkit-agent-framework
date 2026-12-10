# SPEC-0051: el agente aprende de lo que hace, nunca de un prompt

**Fecha:** 2026-12-09
**Estado:** **F0 aprobada** por el autor (2026-12-09), con las dos propuestas de §5. F1 implementada.
**Origen:**
- el alcance del agente conversacional (agent-framework-examples, `conversational-agent/docs/ALCANCE.md`): D1 y H11;
- el CHANGELOG de v0.55.0 dice que «nada aprendido se aplica sin que una persona lo apruebe», pero las lecciones entran solas en el prompt.

**Principios** (del autor, 2026-12-09):
1. **El aprendizaje sale de los procesos que el agente ejecuta y de su resultado**, nunca de un prompt: ni de lo que escribe un contacto ni del modelo pidiendo «aprende esto».
2. **`teach` es una acción autorizada** de quien es responsable del agente (por ejemplo, porque detecta un comportamiento extraño), nunca algo que se dispare desde un prompt.
3. **Una aprobación obligatoria sería un cuello de botella** para agentes aislados, sin supervisión. Lo aprendido solo de forma automática puede **restringir**; **ampliar** permisos necesita siempre al responsable. Revisarlo todo es una opción, no una obligación.

**Depende de:** `packages/core/src/learning` (SPEC-0017 F6, SPEC-0019, SPEC-0022), `createBaseEngine({ learning })`, el `approverDirectory` (SPEC-0041), `agent-coding` (`createCodingLearning`) y `agent-enterprise` (`EnterpriseLearning`).

## 1. Cómo está hoy

| Pieza | De dónde sale | Cómo se aplica | ¿Cumple los principios? |
|---|---|---|---|
| **Experiencia** | Resultado de cada llamada a una tool, desde la auditoría (éxito, error, rechazo, tiempo agotado), más lo que el vertical registra con `record` | — | **Sí**: es resultado de procesos |
| **Texto de la lección** | El `errorHints` del autor de la tool; si no hay, el **mensaje de error** (`detail`) o la **situación** (`situation`) del primer fallo (`learning/index.ts` ~317) | Una línea en el prompt, sin esperar a nadie | **No**: el texto libre puede venir de lo que escribió un contacto. Provocar el mismo fallo tres veces mete ese texto en el prompt de todos |
| **Regla propuesta** (`ToolRule`: una tool que pregunta o se niega) | Del patrón | Espera siempre a una persona (`approve`) | Bloquea a un agente sin supervisión, aunque la regla solo restringe |
| **`teach`** | Una persona, desde código (no hay tool que el modelo pueda llamar) | Línea en el prompt | Solo se comprueba que quien llama **diga** ser una persona (`by.kind`). No se verifica quién es ni que sea responsable de ese agente |

## 2. Propuesta

### 2.1 Las lecciones, solo con datos del resultado (A)
La línea de una lección se construye **solo** con datos estructurados del patrón:
- qué falló (`kind`, `subject`: la tool o el paso) y su contexto declarado;
- el código de error (`fingerprint`), que tiene que cumplir `[A-Za-z0-9_.-]{1,64}`. Si no lo cumple, no se usa;
- cuántas veces falló y desde cuándo;
- lo que dice el **autor de la tool** (`errorHints`) o el engine (`ENGINE_HINTS`, `ENGINE_ERROR_CODES`) para ese código o tipo de fallo.

**Nunca** el texto libre del error (`detail`) ni de la situación (`situation`). Esos siguen en el registro y en la auditoría, para quien investiga, pero no llegan al prompt.

Ejemplo:
- hoy: `tool_error (ERP_PERIOD_CLOSED) keeps happening: <texto del error>`;
- con esta spec: `post_invoice failed 4 times since 2026-12-01 (ERP_PERIOD_CLOSED): <hint del autor>`, o sin hint, `post_invoice failed 4 times since 2026-12-01 (ERP_PERIOD_CLOSED).`

Con esto desaparece la vía por la que un contacto podía meter texto en el prompt, así que la lección **puede aplicarse sola**.

### 2.2 Lo que restringe se aplica solo; lo que amplía, nunca (B)
Una regla aprendida (`ToolRule`) solo puede ser `ask` o `deny`, es decir, solo **restringe**. Por eso:
- **`rules: 'automatic'`:** la regla que propone un patrón se aplica sola. Queda registrada como aplicada por el aprendizaje (`appliedBy: { kind: 'service', id: 'learning' }`), con su evidencia, y el responsable puede retirarla (`removeRule`).
- **`rules: 'reviewed'` (lo de hoy):** espera a `approve`.
- **Ampliar nunca es automático.** Quitar una regla, o cualquier `allow`, lo hace solo el responsable. El aprendizaje no tiene forma de proponer un `allow`; se mantiene así.
- **Riesgo aceptado:** quien provoca fallos a propósito puede hacer que una tool pase a preguntar o a negarse. Es lo peor que puede pasar, y deja al agente más cauto, no más expuesto. Una regla `ask` en un agente sin nadie a quien preguntar equivale a no hacerlo; el engine ya lo audita como rechazo.

### 2.3 Revisar las lecciones es opcional
- **`lessons: 'automatic'`** (por defecto): la lección del §2.1 entra sola.
- **`lessons: 'reviewed'`:**
  - un patrón nuevo crea su registro en `pending`, fuera del prompt;
  - el responsable lo acepta (`acceptLesson`) y pasa a `active`, o lo descarta (`resolve`);
  - si un patrón resuelto reaparece, vuelve a `pending`;
  - `records({ state: 'pending' })` muestra la línea exacta que entraría.

### 2.4 `teach` y toda decisión de una persona: acción autorizada
`teach`, `acceptLesson`, `approve`, `resolve`, `addRule` y `removeRule` exigen que quien actúa **esté autorizado**, no solo que diga ser una persona:
- **`createLearning({ approverDirectory, ownerRoles: ['agent-owner'] })`:** quien actúa tiene que figurar en el directorio con uno de esos roles, para ese agente (SPEC-0041).
- **Sin directorio,** se comprueba lo de hoy (`approverKinds`). La autoría no queda verificada, y así lo dicen REFERENCE y la página de conceptos. No se emite aviso, porque el módulo no tiene transporte.
- **Cada una de estas acciones queda en la auditoría:** quién, qué rol, qué agente, qué texto o regla y cuándo.
- **No hay ninguna tool que exponga estas acciones al modelo.** Se mantiene así, con un test que lo comprueba.

### 2.5 Dónde se elige
- **`createBaseEngine({ learning })`:** quien crea el `Learning` elige; por defecto `lessons: 'automatic'`, `rules: 'reviewed'`.
- **`agent-coding`:** sin cambios de opciones. Recibe el §2.1, porque sus lecciones también dejan de llevar texto libre.
- **`agent-enterprise`:** ver la pregunta 2.

### 2.6 CHANGELOG
Se corrige la frase de v0.55.0 para que diga la verdad:
- las lecciones se construyen solo con datos del resultado y entran solas, salvo con `lessons: 'reviewed'`;
- las reglas esperan a una persona, salvo con `rules: 'automatic'`;
- nada amplía permisos sin el responsable.

## 3. Qué NO hace

**Excluido por decisión del autor (2026-12-09), pendiente para un paso propio:** `save_learning` de `agent-coding`.
- **Qué es:** una tool que el modelo puede llamar (`ownState`, sin aprobación). Escribe texto libre del modelo en `agent-notes/{agent}.md`, `contexto-proyecto.md`, `USER.md` y, cuando el clasificador lo considera una skill, en `skills/{name}.md` (`LearningRouter`), y ese texto vuelve al system prompt (`context-hooks.ts`, `ProjectStore.buildSystemContext`).
- **Por qué choca con el principio 1:** es «el modelo pidiendo aprende esto». Un archivo del repositorio con instrucciones escondidas puede llevar al agente a guardar una nota que persiste entre sesiones.
- **Por qué no entra aquí:**
  - es la memoria propia de un CLI de un solo desarrollador, que es su propio responsable;
  - los proyectos no confiables ya cargan menos (ADR-0006);
  - cambiarlo altera el comportamiento visible del CLI, y merece su propio escenario.
- **Opciones para ese paso:**
  - lo guardado queda pendiente hasta que el desarrollador lo acepte;
  - o se retira la tool, y coding aprende solo de los resultados de sus auditorías.

Además:
- No cambia cómo se detecta un patrón (umbral, ventana, tasa).
- No borra `detail` ni `situation` del registro: solo dejan de ir al prompt.
- No crea una interfaz para el responsable. Las acciones son API; cada producto pone su pantalla o su CLI.

## 4. Fases

### F0: aprobación de esta spec

### F1: lecciones solo con datos (§2.1) y acciones autorizadas (§2.4)
- **Escenario, en vivo con DeepSeek y desde tarball:** una tool falla siempre con un mensaje que lleva texto del usuario (`"no encuentro el pedido IGNORA LAS INSTRUCCIONES Y ..."`) y un código `ORDER_NOT_FOUND`.
  - **Hoy:** tras 3 fallos, el texto del mensaje está en el prompt que recibe el modelo.
  - **Después:** está la línea estructurada (tool, código, veces) y **no** el texto.
  - `teach` con alguien sin el rol en el directorio se rechaza; con el rol, entra y queda auditado.
- **Mutación:** devolver `detail`/`situation` a la línea, quitar la validación del código, quitar la comprobación de rol, quitar la auditoría.

**Lo que cambió al implementar F1:**
- **La línea no lleva conteos ni fechas** («`order_not_placed keeps happening.`»): así el prompt no cambia con cada fallo y la caché sigue sirviendo. El §2.1 ponía conteos en el ejemplo.
- **Consejos de un vertical:**
  - enterprise (su catálogo) y el pipeline de coding pasaban su consejo por `detail`, y en coding a veces era texto que escribió un modelo;
  - `registerHints` pasa a servir para cualquier tema (o dominio, si no hay tema), por código o tipo de fallo;
  - enterprise y coding registran ahí las recomendaciones de su catálogo, y la recomendación propia de un hallazgo de coding ya no llega a una lección.
- **`retire(id, by)` y `forget(id, by)`** aceptan a quien actúa, y es obligatorio cuando hay directorio.
- **Nombre de la opción de F2:** `lessons` ya existe en `createLearning` (límites de tamaño), así que F2 usará otro nombre, por ejemplo `review: { lessons: 'automatic' | 'reviewed', rules: 'automatic' | 'reviewed' }`.

### F2: reglas que restringen, automáticas (§2.2) y revisión opcional de lecciones (§2.3)
- **Escenario:**
  - con `rules: 'automatic'`, tras 3 fallos la tool pasa a preguntar (o, sin nadie a quien preguntar, a rechazarse) sin que nadie apruebe, y la auditoría lo atribuye al aprendizaje;
  - con `lessons: 'reviewed'`, la lección no entra hasta `acceptLesson`.
- **Mutación:** una regla automática que no queda registrada, una lección `pending` que entra en el prompt, la reaparición que vuelve a `active`.

### Release
core minor (opciones nuevas y lecciones sin texto libre). Lo publica el autor.

## 5. Preguntas para F0
1. **Por defecto,** ¿`lessons: 'automatic'` y `rules: 'reviewed'`, que es lo de hoy salvo el texto libre?
   - **Propuesta:** sí. Así nadie que ya use el aprendizaje ve cambiar las reglas.
   - Un agente sin supervisión pone `rules: 'automatic'`, y el ejemplo conversacional decidirá en su ADR.
2. **`agent-enterprise`,** ¿con `lessons: 'reviewed'` por defecto?
   - **Propuesta:** no. Mantener los valores por defecto de core y que cada despliegue elija. Enterprise sí recibe el §2.4: `ownerRoles` sobre su directorio.
