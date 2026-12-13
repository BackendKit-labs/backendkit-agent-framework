# ADR-0014: lo que un agente aprende solo puede restringirle; ampliar es de su responsable

**Fecha:** 2026-12-12
**Estado:** Aceptado (decisión del autor en SPEC-0051; F1 publicada en agent-core 0.56.0, F2 pendiente)
**Spec:** [SPEC-0051](../specs/SPEC-0051-lecciones-revisadas.md)

## Contexto

Muchos agentes trabajan sin nadie que los supervise: un bot de trading, un research desk, un daemon que recupera runs, un agente de cobranza nocturno, uno conversacional de madrugada. Si cada cosa aprendida esperara una aprobación, el aprendizaje se pararía justo donde más falta hace. Si nada esperara, un agente podría darse permisos a sí mismo, o alguien podría enseñarle cualquier cosa escribiéndole.

## Decisión

1. **Se aprende de lo que el agente hace, nunca de un prompt.** Las lecciones salen de los resultados de sus procesos (fallos, resultados registrados con `trackOutcome`), y su texto solo de hechos estructurados y de consejos escritos en código (SPEC-0051 F1).
2. **Lo aprendido solo restringe, y eso se aplica sin esperar.** Una lección o una regla que hace al agente más prudente (no repetir algo que falla, pedir confirmación antes, no usar una tool en cierto contexto) entra sola. La revisión es opcional (SPEC-0051 F2).
3. **Ampliar siempre lo decide el responsable del agente.** Nada aprendido quita una restricción, da un permiso o relaja una política.
4. **Enseñar es una acción del responsable, autorizada y auditada.** `teach`, aprobar, retirar y olvidar los hace quien el directorio dice que es responsable (`approverDirectory`, `ownerRoles`). Ninguna tool deja a un modelo hacerlo.
5. **No depende del canal.** Vale igual para un agente conversacional que para uno por lotes, un monitor o un flujo.

## Consecuencias

### Positivas
- Un agente aislado mejora sin cuello de botella humano.
- El peor caso de aprender mal es un agente más prudente de la cuenta, no uno con más poder.

### Negativas / trade-offs
- Una restricción aprendida por error frena al agente hasta que alguien la retira: hay que poder verla y retirarla (`retire`, `forget`).
- Distinguir «restringe» de «amplía» debe hacerse por construcción (qué efectos puede tener una regla aprendida), no por juicio caso a caso.

## Alternativas consideradas
- **Toda lección espera aprobación** (D1 original del agente conversacional). Rechazada: es un cuello de botella para los agentes sin supervisión.
- **Todo se aplica solo.** Rechazada: un agente podría ampliarse a sí mismo.
- **Aprender del texto de los usuarios** (un «recuerda que…» en el chat). Rechazada: es una vía de inyección; para eso está la memoria del sujeto (ADR-0012), no el aprendizaje.
