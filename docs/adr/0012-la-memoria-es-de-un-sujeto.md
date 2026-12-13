# ADR-0012: la memoria es de un sujeto, no de un engine

**Fecha:** 2026-12-12
**Estado:** Aceptado (2026-12-12, opción A)
**Spec:** [SPEC-0052](../specs/SPEC-0052-memoria-por-sujeto.md)

## Contexto

Un agente rara vez sirve a una sola cosa. Atiende a muchos **sujetos** y debe recordar cada uno por separado:

| Agente | Sujeto | Qué recuerda de él |
|---|---|---|
| conversacional | un contacto | preferencias, lo que pidió, una alergia |
| cobranza (order-to-cash) | un cliente | promesas de pago, disputas abiertas |
| coding | un repositorio | convenciones, decisiones, qué falló |
| trading / research desk | un instrumento | cómo se comportó, qué tesis se descartó |
| monitor o daemon | un dispositivo o un servicio | incidentes anteriores, qué arregló cada uno |

Hoy la memoria es fija por engine (`createBaseEngine({ memorySystem })`). Separar sujetos obliga a crear un engine por sujeto, con su historial, sus tools y su coste por duplicado, y a garantizar fuera del framework que no haya dos instancias del mismo sujeto. Además:

- **No hay recuerdos fijados.** La retención (`maxEpisodes`, resumen) y la curva de olvido pueden podar lo que no debe perderse: una alergia, un «no llamar», una restricción regulatoria de un cliente.
- **El contrato de almacenamiento es síncrono.** `MemoryStoreBackend` (`insert`, `getAll`…) devuelve valores, no promesas. Ningún backend sobre Postgres, Redis o una base vectorial puede implementarlo. Solo existen el de memoria y el de fichero JSON.
- **Los vectores son opcionales** (`embedFn`); sin ellos la búsqueda es por palabras.

La identidad (`identity`), la sesión y el historial también son del engine, y sus runs van en serie. Este ADR trata solo la memoria: lo que se recuerda de un sujeto entre runs. Un historial por sujeto (una conversación) es otra decisión.

## Decisión

**La memoria pertenece a un sujeto que el run declara. Un engine sirve a muchos sujetos sin mezclar lo que recuerda de cada uno.**

1. **El sujeto lo pone quien ejecuta, no el modelo.** El run declara de qué sujeto es (por defecto, `identity.userId`). El modelo nunca elige ni cambia de sujeto.
2. **Aislamiento por construcción.** Cada sujeto tiene su propio almacén; no un almacén compartido con filtros. Un fallo en un filtro filtraría datos de otro sujeto, y uno separado no puede.
3. **Recuerdos fijados.** Una entrada puede marcarse como fijada: la retención y el olvido no la podan, y se recupera antes que lo relevante, dentro de un tope explícito.
4. **El contrato de almacenamiento pasa a ser asíncrono.** Así un backend duradero puede implementarlo. Los backends (Postgres, Redis, vectorial) viven en paquetes aparte (ADR-0008); core solo define el contrato y trae los de memoria y fichero.
5. **El sujeto no es la conversación.** Un sujeto puede tener muchas sesiones, procesos o runs, y lo que se recuerda de él los cruza.

### Cómo se expresa el sujeto (decidido: A)

| Opción | Cómo | Pros | Contras |
|---|---|---|---|
| **A (recomendada)** | `memorySystem` acepta una fábrica `(subject) => MemorySystem`, que el engine resuelve en cada run y cachea | aislamiento por construcción; el código actual sigue igual (una instancia = un solo sujeto) | la fábrica es del usuario: puede devolver la misma instancia a dos sujetos |
| B | un `MemorySystem` con almacén único y un campo `subject` en cada registro | un solo almacén, consultas cruzadas fáciles | aislamiento por filtro: el fallo que (2) quiere evitar |
| C | seguir con un engine por sujeto y documentarlo | sin cambios | coste y coordinación por duplicado; cada vertical lo reinventa |

## Consecuencias

### Positivas
- Un engine, o un grupo pequeño de engines, procesa trabajo de muchos sujetos (un lote de clientes, una cola de incidentes) sin mezclar lo que recuerda de cada uno, y sin un engine por sujeto.
- Lo crítico de un sujeto no se pierde por retención.
- Abre la puerta a memorias duraderas y vectoriales en producción.

### Negativas / trade-offs
- Romper el contrato de `MemoryStoreBackend` es un cambio mayor para quien tenga un backend propio.
- La fábrica de la opción A mueve al usuario la responsabilidad de no reutilizar instancias. El framework puede detectarlo (misma instancia para dos sujetos → error), pero no impedir una fábrica mal escrita.
- Los recuerdos fijados ocupan prompt siempre: el tope es obligatorio.
- Un agente con conversación por sujeto sigue necesitando un historial por sujeto: con este ADR, un engine por conversación sigue siendo la forma, pero su memoria ya no depende de él.

## Alternativas consideradas
- **Resolverlo en cada ejemplo.** Rechazada: es lo que hace hoy el agente conversacional, y lo tendría que repetir cada vertical con sujetos.
- **Fijar por etiqueta con una convención** (`critico`) en vez de un campo. Rechazada: la retención no conoce las etiquetas; la convención solo funciona si cada almacén se configura sin retención.
