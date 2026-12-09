# SPEC-0050: un solo camino de aprobación

**Fecha:** 2026-12-09
**Estado:** **F0 aprobada** por el autor (2026-12-09). Pregunta 1: opción A (core patch; mejorar la vista previa queda como paso propio). Pregunta 2: se acepta el endurecimiento de (h). F1 implementada.
- **Ronda 2 del verificador.** Con solo `onToolApproval` se recuperó lo que el camino nuevo cambiaba sin decisión:
  - argumentos JSON que no son un objeto: se preguntan y la tool los rechaza;
  - un callback que lanza error hace fallar el run;
  - `approverTimeoutMs` y `forbidSelfApproval` solo van con un aprobador;
  - el texto de auditoría «rejected by the approver».

  Además, un sandbox sin respuesta para una tool ya no la deja pasar: decide la regla de los hechos.
- **Hallazgo al portar los tests de `ApprovalGate`:** el camino de políticas no seguía ADR-0010. Un `alwaysAsk` que lanzaba error denegaba la llamada en lugar de preguntar, y unos argumentos que no son JSON pasaban sin preguntar. Corregido en el camino único: ahora se pregunta a una persona.
**Origen:** SPEC-0049. Para que `ownState` valiera en todas partes hubo que tocar dos caminos que deciden lo mismo, y en uno apareció un hueco que el otro no tenía (`alwaysAsk` sin nadie a quien preguntar, #439). No es la primera vez que divergen: ADR-0009 lo registra el 2026-11-28.
**Depende de:**
- `engine/ApprovalGate.ts`, el camino antiguo;
- `engine/GovernanceGate.ts`, el camino nuevo;
- `governance/approval.ts` (`approverFromCallback`);
- `governance/policy.ts`;
- `agent-sandbox` (`approvalFor`);
- el CLI de `agent-coding`, que es quien usa el camino antiguo.

**Tipo de cambio:** interno en `core`. `onToolApproval` se mantiene con la misma firma, y `ApprovalGate` no es API pública (no se exporta).

## 1. Problema

El engine decide si una llamada corre por uno de dos caminos (`AgentEngine` ~2056):

| Camino | Cuándo | Qué decide |
|---|---|---|
| **Nuevo** (`GovernanceGate`) | hay `policy`, `approver` o `approvals` | políticas (`defaultToolPolicy`, `declaredAskPolicy`), aprobador, aprobaciones guardadas, roles y auditoría de quién aprobó |
| **Antiguo** (`ApprovalGate`) | todo lo demás: solo `onToolApproval`, solo sandbox, o nada | las mismas reglas de ADR-0009, reescritas a mano |

El camino nuevo ya sabe usar `onToolApproval`: si hay `policy` y `onToolApproval`, lo adapta con `approverFromCallback`, incluido «aprobar todo». El antiguo solo sigue vivo para la configuración sin políticas, que es la del CLI de coding.

**El coste:** cada regla nueva hay que escribirla dos veces y probarla dos veces, y cuando una copia se olvida, el mismo agente se comporta distinto según cómo se configure la aprobación.

## 2. Qué hace distinto hoy el camino antiguo

Revisado en el código. Son las diferencias que hay que conservar o decidir:

| # | Situación | Antiguo | Nuevo, tal cual |
|---|---|---|---|
| a | **Sandbox con su política de aprobación** (`approvalFor`), por ejemplo el preset `auto-edit` de coding | El sandbox **sustituye** la regla de los hechos: si dice `none`, `write_file` corre sin preguntar | El sandbox **se suma** a `defaultToolPolicy` y gana el ask: `write_file` preguntaría. **Rompería `auto-edit`** |
| b | Sandbox dice `ask` y no hay aprobador | Decisión `sandbox_denied` (`SANDBOX_DENIED`), con evento de sandbox | `deny`: «needs approval … and no approver is configured» |
| c | Nadie a quien preguntar, sin sandbox | `ungoverned` con su mensaje; `allowUngovernedTools: true` deja correr | Sin política no hay camino nuevo. Hay que dar a `allowUngovernedTools` el mismo efecto |
| d | Vista previa de los argumentos para quien aprueba | Los primeros 200 caracteres, sin aviso | `previewArgs`: hasta 4 000, con «… N more characters NOT shown» |
| e | Auditoría de una aprobación | Solo `run` o `rejected` | Registra `approval: { id, by }` y `asked` (más información) |
| f | «Aprobar todo», `disableToolApproval` | Bandera en la puerta; `destructive` y `alwaysAsk` siguen preguntando | `CallbackApprover`: la misma regla (lo que acepta solo `human` sigue preguntando) |
| g | `destructive` o `alwaysAsk` con el sandbox en `none` **y con aprobador** | Pregunta igual, a una persona | Igual: `accepts: ['human']` |
| h | `destructive` o `alwaysAsk` con el sandbox en `none` **y sin aprobador** (los presets `full` y `read-only` aprueban `none`) | **Corre sin que nadie lo apruebe:** la rama sin aprobador devuelve `run` en cuanto hay sandbox, antes de mirar los hechos. Es el mismo tipo de hueco que encontró el verificador en #439 | Se rechaza: hace falta una persona y no hay. **Es un endurecimiento deliberado** (ver la pregunta 2) |
| i | `ask_agent` (delegar) | No pasa por la puerta | Pasa por las políticas, pero declara `readOnly`, así que corre sin preguntar. Sin cambio; va en la matriz |
| j | Tiempo de espera del aprobador, auto-aprobación, varias llamadas a la vez | Sin tiempo de espera; las preguntas, de una en una | `approverTimeoutMs` y `forbidSelfApproval` están apagados por defecto; las preguntas también van de una en una (`serialize`). Sin cambio |
| k | Nadie a quien preguntar y sin `policy` | Rechazo `ungoverned` | **Trampa:** tal cual, el constructor dejaría solo `declaredAskPolicy`, que **lo permite todo** salvo `alwaysAsk`. Hay que mantener el rechazo de (c) de forma explícita |

## 3. Propuesta

**Todo pasa por el camino nuevo.** `ApprovalGate` y `decideLegacy` desaparecen.

- **`onToolApproval` sin `policy`:** el engine lo adapta con `approverFromCallback`, como ya hace cuando hay `policy`.
- **Política por defecto:** la misma regla de los hechos que hoy aplica el camino antiguo.
  - **(a) Con un sandbox que decide la aprobación,** la política por defecto **delega en él** en lugar de sumarse. Se mantiene lo que no se delega: `destructive` y `alwaysAsk` preguntan a una persona. Es lo que hace hoy el camino antiguo, escrito como política (`sandboxApprovalPolicy`).
  - Una `policy` propia se sigue combinando con el sandbox como hoy (gana el ask): quien escribe su política decide.
- **(b)** Sandbox `ask` sin aprobador: se conserva `sandbox_denied` y su evento.
- **(c) y (k)** Nadie a quien preguntar: se conservan el mensaje `ungoverned` y `allowUngovernedTools`. Hay un rechazo explícito: sin `policy` ni nadie a quien preguntar, solo corre lo que corre hoy.
- **(d)** Vista previa: ver la pregunta 1.
- **(e)** Auditoría: la del camino nuevo. Gana información y no pierde nada.
- **(h)** `destructive` o `alwaysAsk` sin aprobador se rechaza también con un sandbox. Ver la pregunta 2.

## 4. Qué NO hace
- No cambia cuándo se pregunta. Las reglas son las de ADR-0009.
- No cambia la firma de `onToolApproval` ni el evento `tool_approval_request`.
- No toca `runApproved`, las aprobaciones guardadas ni los roles.

## 5. Fases

### F0: aprobación de esta spec

### F1: core
- **Escenario, una matriz de paridad.** Un script ejecuta las mismas llamadas con el código de master y con el de la rama, y compara:
  - **configuraciones:**
    - nada configurado;
    - `allowUngovernedTools`;
    - solo `onToolApproval`, respondiendo approve, reject y approve_all;
    - sandbox de coding con los presets `read-only`, `ask`, `auto-edit` y `full`, con y sin `onToolApproval`;
    - un aprobador que tarda en responder;
  - **tools:** una `readOnly`, una `ownState`, una sin hechos, una `destructive`, `write_file`, `run_command`, `ask_agent` y una con `alwaysAsk`;
  - **llamadas con argumentos que no son JSON válido,** para ver qué recibe quien aprueba;
  - **por cada combinación se compara:**
    - por qué tools se preguntó;
    - si cada llamada corrió;
    - la decisión de auditoría;
    - el texto del rechazo.

  Antes del cambio, la matriz se genera con master y queda guardada. Después tiene que dar lo mismo. Las únicas diferencias permitidas son las decididas en §2 d, e y h, y quedan listadas.
- **En vivo:** el CLI de coding con DeepSeek en `auto-edit`. Pregunta por `run_command` y no por `write_file`, igual que hoy.
- **Mutación:** quitar, uno por uno:
  - la delegación en el sandbox (a);
  - el `sandbox_denied` (b);
  - el rechazo `ungoverned` (c y k);
  - el rechazo de (h).

  Cada uno tiene que hacer fallar la matriz o un test.
- **Docs:**
  - REFERENCE: desaparece «the legacy gate»;
  - concepto de política;
  - registro en ADR-0009;
  - guía de migración: (h) y, según la pregunta 1, la vista previa.

### Release
Según la pregunta 1. Lo publica el autor.

## 6. Preguntas para F0
1. **Vista previa (§2 d).** El tercer argumento de `onToolApproval`, que es público, cambia según la opción.
   - **Opción A: el adaptador conserva la vista previa antigua solo para `onToolApproval`** (200 caracteres de lo que mandó el modelo). El CLI queda idéntico. Core **patch**.
   - **Opción B: la vista previa del camino nuevo** (hasta 4 000 caracteres del JSON, con aviso de corte). Quien aprueba ve lo que importa, pero cambia la entrada de un callback público. Core **minor**, y hay que subir el rango de coding.
   - **Propuesta: A ahora.** Este paso es un refactor y no debe cambiar lo que ve nadie. Mejorar la vista previa sería otro paso, con su propio escenario.
2. **(h): `destructive` o `alwaysAsk` con un sandbox que no pide aprobación y sin aprobador.** Hoy corre sin que nadie lo apruebe; al unificar se rechaza.
   - **Propuesta:** aceptarlo como endurecimiento, porque es el mismo hueco que cerramos en #439 para el caso sin sandbox.
   - Si se quiere que el preset `full` lo deje pasar, tendría que decirlo el preset de forma explícita, no un hueco.
   - Afecta a quien use `full` o `read-only` sin aprobador y tools `destructive`. En `read-only` el sandbox ya rechaza los efectos por su modo, así que en la práctica afecta a `full`.
