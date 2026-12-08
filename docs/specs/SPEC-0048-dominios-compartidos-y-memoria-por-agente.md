# SPEC-0048: dominios compartidos y memoria que cada agente necesita

**Fecha:** 2026-12-08
**Estado:** **Borrador.** Decisiones propuestas; falta la aprobación del autor (F0).
**Origen:** el análisis de memoria del 2026-12-08 (cómo sabe un agente qué tomar de la memoria) y la pregunta de los criterios de gate con dominio, que quedó aparcada al retirar reflection (SPEC-0019 F7, #431).
**Depende de:**
- `packages/core/src/agent-memory` (`MemorySystem`, `EpisodicMemory`, `SemanticMemory`, `scoring.ts`);
- el módulo de aprendizaje (`packages/core/src/learning`, SPEC-0017 F6), cuyas experiencias ya llevan `domain`;
- los gates de flow (`packages/core/src/flow`, `gate.criteria: string[]`) y `complianceGate` de `agent-enterprise`.

**Tipo de cambio:**
- en `core`: un campo opcional `domains` en `AgentProfile`, un campo `domain` opcional en lo que se guarda en memoria y en los criterios de gate, y una recuperación nueva (`buildContextBlock` por agente);
- en `agent-enterprise`: sus dominios (`ENTERPRISE_DOMAINS`) se convierten en el vocabulario que usan memoria, gates y aprendizaje;
- en `agent-coding`: sus agentes declaran dominio (`backend`, `frontend`, `security`…).

**Objetivo:** que cada agente reciba de la memoria **lo que su tarea necesita**: primero lo de su dominio, ordenado por relevancia, dentro de un presupuesto. Y que memoria, gates y aprendizaje hablen del mismo dominio, así un fallo en un gate de `legal` acaba en una lección del agente `legal`.

## 1. Problema

**Lo que hace hoy la memoria** (`MemorySystem.buildContextBlock`):
- Se calcula **una vez por `run()`**, con la entrada del usuario (`AgentEngine` ~782), y el mismo bloque entra en el prompt de **todos** los agentes (`buildSystemPrompt`, ~1247). Un subagente al que se delega «revisa la cláusula 7» recibe la memoria que coincide con la petición original, no con su tarea.
- Elige por **coincidencia de palabras** (`keywordScore`): 5 episodios y 3 conocimientos. La memoria semántica usa embeddings solo si se pasa un `embedFn`, y coding no lo pasa. «Rescindir» no encuentra «terminación del contrato».
- No sabe de quién es cada recuerdo: los episodios tienen `tags` libres y los conocimientos `metadata` libre. No hay dominio.
- No tiene tope de tamaño propio: el número es fijo (5 + 3), sea cual sea la longitud de cada recuerdo.

**Lo que hace hoy el aprendizaje:** las experiencias llevan `domain` (string libre) y las lecciones van por agente (`lessonsFor(agentId)`). Pero los fallos de un gate de flow caen en el dominio `agent`, porque los criterios son `string[]` sin dominio, y no proponen regla (#431).

**Por qué un dominio solo no basta** (la pregunta del autor): el dominio dice **dónde mirar**, no **qué sirve ahora**. Dentro de `legal` puede haber 300 recuerdos; una tarea de `legal` puede necesitar un dato de `finanzas`; una lección y un dato sueltos no pesan igual; y nada de eso cabe entero en el prompt.

## 2. Decisiones propuestas

| # | Pregunta | Propuesta |
|---|---|---|
| D1 | ¿Qué es un dominio? | Un nombre (`legal`, `finanzas`, `backend`), sin jerarquía. El vocabulario lo pone cada vertical: enterprise los suyos (`ENTERPRISE_DOMAINS`), coding los de sus agentes. `core` no trae ninguno y no valida contra una lista: un dominio desconocido es un dominio más. |
| D2 | ¿Cómo declara un agente su dominio y qué consulta además? | **Aprobada.** Dos niveles:<br>- **El vertical define el mapa por defecto**, una vez: `relatedDomains: { legal: ['finanzas'], compras: ['finanzas', 'legal'], rrhh: ['legal'] }`. enterprise lo trae hecho con sus dominios.<br>- **Cada agente declara los suyos** (`AgentProfile.domains?: { own: string[]; related?: string[] }`) y puede **sobrescribir** el mapa: `related: []` para no consultar nada más, u otra lista.<br>Lo normal no exige configurar nada y la excepción se escribe donde aplica. Sin `domains`, el agente se comporta como hoy (toda la memoria compite por relevancia).<br>**`related` no es un permiso:** solo decide qué entra en el prompt si sobra sitio. Que un dato de `finanzas` no llegue nunca a `rrhh` es control de acceso y queda fuera (§3). |
| D3 | ¿Cómo se marca un recuerdo? | Campo opcional `domain` en el episodio y en el conocimiento. `memory_remember` y `memory_save_knowledge` lo rellenan **solos** con el primer dominio `own` del agente que llama; el modelo no tiene que acordarse. Un recuerdo sin dominio es **común**: cualquier agente lo puede recibir, como hoy. |
| D4 | ¿Cómo se elige lo que entra? (el núcleo) | Por agente y por tarea, en este orden:<br>1. **Lecciones aprobadas del agente** (`lessonsFor`), siempre, primero. Son pocas y ya pasaron por una persona.<br>2. **Recuerdos de sus dominios `own` y comunes**, ordenados por relevancia con la tarea.<br>3. **Recuerdos de sus dominios `related`**, solo si queda presupuesto.<br>4. Nada de otros dominios.<br>Dentro de cada grupo solo entra lo que pasa el **umbral de relevancia** (D6). |
| D5 | ¿Con qué texto se mide la relevancia? | Con **la tarea del agente**: la entrada del usuario para el agente principal, la instrucción de la delegación para un subagente. El bloque deja de calcularse una vez por `run()` y pasa a calcularse **por agente al construir su prompt**. |
| D6 | ¿Cómo se mide la relevancia? | Con embeddings si la memoria tiene `embedFn` (similitud coseno); si no, la coincidencia de palabras de hoy. Umbral configurable (`minRelevance`), con un valor por defecto para cada método. Un recuerdo usado a menudo y reciente gana a igual relevancia, con la puntuación que ya existe (`recallCount`, curva de olvido). |
| D7 | ¿Cuánto entra? | Un **presupuesto en caracteres** para el bloque (`memoryBudget`, por defecto 4 000), en vez de «5 + 3». Se llena en el orden de D4 y se corta por recuerdo entero, nunca a mitad. |
| D8 | ¿Los criterios de gate llevan dominio? | Sí, opcional: `criteria: (string \| { text: string; domain?: string })[]`. El fallo de un criterio con dominio se registra como experiencia de **ese** dominio, así el aprendizaje propone la lección al agente de ese dominio. Un criterio de texto, sin dominio, sigue como hoy (`agent`). |
| D9 | ¿Qué se aplica de lo aprendido? | Nada cambia: una lección o regla solo se aplica aprobada por una persona. Esta especificación solo cambia **a quién** llega. |
| D11 | ¿Y un agente en solitario (un solo perfil, sin delegar)? | Funciona igual, con lo que aplica:<br>- **Su tarea** es la entrada del usuario (D5 no le cambia nada).<br>- **Gana** las lecciones primero, el umbral de relevancia y el presupuesto (D4, D6, D7).<br>- **El dominio solo filtra si comparte memoria** con otros agentes (el mismo `knowledge.json`, el mismo almacén en varios procesos). Con su propia memoria, todo es suyo y el filtro no quita nada.<br>- **Conviene declararlo igualmente:** lo que guarde quedará marcado con su dominio, y si mañana comparte memoria, sus recuerdos no llegarán a agentes de otros dominios. Sin dominio, lo guardado es común y lo ve cualquiera (D3).<br>- **Sin vertical** (un `createBaseEngine` suelto) no hay mapa de relacionados: solo cuenta lo que declare su perfil. |
| D10 | ¿Compatibilidad? | Todo es opcional. Sin `domains` en los perfiles, sin `domain` en la memoria y sin criterios con dominio, el comportamiento es el de hoy **salvo** D5 y D7: el subagente recibe memoria de su tarea, y el bloque tiene tope de caracteres. Los dos se anuncian como cambio de comportamiento (minor de `core`). |

### Ejemplo

```ts
const legal: AgentProfile = {
  id: 'legal',
  domains: { own: ['legal'], related: ['finanzas'] },
  // ...
};

const memory = createMemorySystem({
  semantic: { provider: 'json', path: 'kb.json', embedFn },   // relevancia por embeddings
  retrieval: { memoryBudget: 4_000, minRelevance: 0.35 },
});
```

Delegación «revisa la cláusula 7 del contrato con Acme»: el agente `legal` recibe, por este orden:
1. su lección aprobada «la cláusula de rescisión suele faltar»;
2. los recuerdos de `legal` parecidos a «cláusula 7 contrato Acme», por ejemplo «Acme pidió 60 días de preaviso»;
3. si cabe, de `finanzas`: «límite de gasto con Acme: 50 000 EUR».

No le llega «el deploy de ventas falló el martes».

## 3. Fuera de alcance

- Jerarquía de dominios (`legal/laboral`) y herencia.
- Un clasificador automático que ponga dominio a lo que ya está guardado. Lo antiguo queda como común (D3).
- Memoria por usuario en agentes servidos (aparcado aparte).
- Aplicar sola una regla aprendida de enterprise (aparcado; D9).

## 4. Preguntas abiertas para el autor

1. ~~Dominios relacionados~~: **respondida** (D2): mapa del vertical por defecto, sobrescribible por agente.
2. **D5, cambio de comportamiento:** que el subagente reciba la memoria de su tarea, y no la del usuario, ¿va por defecto o detrás de una opción?
3. **D7:** ¿4 000 caracteres por defecto, o proporcional a la ventana del modelo?
4. **coding:** ¿se le da un `embedFn` por defecto cuando el proveedor tenga embeddings (DeepSeek no tiene), o se queda en palabras?

## 5. Fases

| Fase | Qué | Cómo se demuestra |
|---|---|---|
| F0 | Aprobación de decisiones y preguntas | El autor responde §4 |
| F1 | `domains` en el perfil, `domain` en la memoria y en las tools (D2, D3) | Un agente `legal` que recuerda algo lo guarda con `domain: 'legal'`, sin que el modelo lo diga |
| F2 | Recuperación por agente y tarea, con presupuesto (D4–D7) | Escenario con DeepSeek: 300 recuerdos de 3 dominios; el subagente `legal` recibe solo `legal`, comunes y, si cabe, `finanzas`, y el bloque no pasa del presupuesto. Falla en master: recibe lo que coincide con la petición del usuario, de cualquier dominio |
| F3 | Criterios de gate con dominio (D8) | Un gate de flow con un criterio `{ text, domain: 'legal' }` que falla 3 veces propone la lección al agente `legal` |
| F4 | enterprise y coding declaran dominios; docs y guía de migración | Plantilla enterprise: el agente de `finanzas` no recibe recuerdos de `legal` |
