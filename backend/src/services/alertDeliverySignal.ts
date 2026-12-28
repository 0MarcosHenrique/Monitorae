/**
 * Ponte "melhor esforço" entre o runner e o dispatcher (01C.12B-3). O runner chama `signalDeliveries()` DEPOIS do commit;
 * a função nunca lança nem espera: sem runtime registrado (ou com falha), o dispatcher simplesmente acha as entregas no
 * próximo ciclo, porque a intenção já está no PostgreSQL. Nenhum efeito colateral no import.
 */
let hook: (() => void) | null = null

export const setDeliverySignal = (next: (() => void) | null): void => {
  hook = next
}

export const signalDeliveries = (): void => {
  try {
    hook?.()
  } catch {
    // o sinal é só uma otimização de latência
  }
}
