import type { Transport } from "../transport.js";

export type TransportStage<
  In extends Transport = Transport,
  Out extends Transport = In,
> = (transport: In) => Out;

export function pipeTransport<T0 extends Transport>(base: T0): T0;
export function pipeTransport<T0 extends Transport, T1 extends Transport>(
  base: T0,
  s1: TransportStage<T0, T1>,
): T1;
export function pipeTransport<
  T0 extends Transport,
  T1 extends Transport,
  T2 extends Transport,
>(
  base: T0,
  s1: TransportStage<T0, T1>,
  s2: TransportStage<T1, T2>,
): T2;
export function pipeTransport<
  T0 extends Transport,
  T1 extends Transport,
  T2 extends Transport,
  T3 extends Transport,
>(
  base: T0,
  s1: TransportStage<T0, T1>,
  s2: TransportStage<T1, T2>,
  s3: TransportStage<T2, T3>,
): T3;
export function pipeTransport<
  T0 extends Transport,
  T1 extends Transport,
  T2 extends Transport,
  T3 extends Transport,
  T4 extends Transport,
>(
  base: T0,
  s1: TransportStage<T0, T1>,
  s2: TransportStage<T1, T2>,
  s3: TransportStage<T2, T3>,
  s4: TransportStage<T3, T4>,
): T4;
export function pipeTransport<
  T0 extends Transport,
  T1 extends Transport,
  T2 extends Transport,
  T3 extends Transport,
  T4 extends Transport,
  T5 extends Transport,
>(
  base: T0,
  s1: TransportStage<T0, T1>,
  s2: TransportStage<T1, T2>,
  s3: TransportStage<T2, T3>,
  s4: TransportStage<T3, T4>,
  s5: TransportStage<T4, T5>,
): T5;
export function pipeTransport<
  T0 extends Transport,
  T1 extends Transport,
  T2 extends Transport,
  T3 extends Transport,
  T4 extends Transport,
  T5 extends Transport,
  T6 extends Transport,
>(
  base: T0,
  s1: TransportStage<T0, T1>,
  s2: TransportStage<T1, T2>,
  s3: TransportStage<T2, T3>,
  s4: TransportStage<T3, T4>,
  s5: TransportStage<T4, T5>,
  s6: TransportStage<T5, T6>,
): T6;
export function pipeTransport(
  base: Transport,
  ...stages: readonly TransportStage<any, any>[]
): Transport {
  let current: Transport = base;
  for (const stage of stages) {
    current = stage(current);
  }
  return current;
}
