# ADR-0013: una acción aprobada más tarde reanuda el trabajo que la pidió

**Fecha:** 2026-12-12
**Estado:** Aceptado (2026-12-12)
**Spec:** SPEC-0053 (pendiente)

## Contexto

Con `approvals` (SPEC-0014 §6), una llamada que nadie aprueba en el momento queda pendiente y el modelo sabe que no se ejecutó. Cuando alguien la aprueba, `runApproved(id)` la ejecuta. Esto aparece en cualquier agente que trabaja sin nadie delante:

- un agente de tesorería propone un pago y un responsable lo aprueba horas después;
- un agente de coding o un daemon de recuperación pide ejecutar un comando destructivo;
- un agente conversacional necesita que el propio usuario confirme una acción, y el «sí» llega como un mensaje nuevo.

Los flujos (`FlowHost`, paso humano) ya reanudan solos. El engine no:

- **El resultado no vuelve al trabajo.** `runApproved` devuelve el resultado, pero no lo añade a la sesión de la que salió la llamada. El siguiente run no sabe que la acción se ejecutó, salvo que el código del usuario se lo cuente.
- **No toma el cerrojo de `run()`.** Una ejecución aprobada puede ir a la vez que un turno del mismo engine y pisar su historial.
- **Quién aprueba es global.** `forbidSelfApproval` vale para todo el engine. No se puede decir «esta acción la confirma el propio principal; esta otra, solo el personal».
- **Esperar bloquea.** Un `approver` que espera la respuesta bloquea el `run()`; si la respuesta llega por el mismo canal que el siguiente turno, se queda bloqueado para siempre.

## Decisión

**Una acción pendiente se aprueba fuera del run, y al ejecutarse vuelve a la sesión que la pidió.**

1. **`runApproved` entra por la misma cola que `run()`**: nunca va a la vez que un turno del mismo engine.
2. **El resultado se añade a la sesión de origen** como resultado de esa llamada, con su decisión y quién la aprobó. El siguiente run continúa sabiendo qué pasó. Que además se lance un run para avisar es decisión de quien llama (una opción), no automático.
3. **Quién puede aprobar se declara por acción**, no por engine. Una acción puede declarar que la confirma el propio principal (su `identity`), y otra que la aprueba un rol (`approverRoles`). `forbidSelfApproval` sigue siendo el valor por defecto para lo que no declara nada.
4. **Como mucho una vez, y se sabe si se reanudó.** Ya se marca como ejecutada antes de ejecutar. Se añade el estado «reanudada», para que un proceso que cae entre la ejecución y la vuelta a la sesión la retome al arrancar.

## Consecuencias

### Positivas
- Un agente sin supervisión puede pedir permiso y seguir horas después, sin código propio de reanudación.
- La confirmación del propio usuario y la aprobación del personal conviven en el mismo engine.
- Desaparece una carrera entre ejecución aprobada y turno.

### Negativas / trade-offs
- `runApproved` puede esperar a que termine un turno largo.
- La sesión de origen debe seguir existiendo: si se borró, la ejecución se audita pero no tiene dónde volver.
- Declarar quién aprueba cada acción es una superficie más que revisar.

## Alternativas consideradas
- **Un `approver` que espera dentro del run.** Rechazada: se bloquea cuando la respuesta llega como el siguiente mensaje, y retiene el run durante horas.
- **Dejar la reanudación a cada aplicación.** Rechazada: cada una repite cola, marca de reanudada y mensaje al modelo, y es donde aparecen las carreras.
- **Convertir toda acción aprobable en un flujo.** Rechazada como regla: los flujos son para procesos con pasos; una sola acción no debería obligar a modelarlos.
