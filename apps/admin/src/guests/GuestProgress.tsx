import { formatNumber } from "../format.js";

const MOST_STAMPS_DRAWN = 12;

/** A stamp card when it is small enough to draw, otherwise a bar. */
export function GuestProgress({ have, need, unit, large }: {
  have: number;
  need: number;
  unit: string;
  /** Draws it full width and names the reward it leads to. */
  large?: string;
}) {
  const drawn = unit === "stamps" && need <= MOST_STAMPS_DRAWN;
  // Two even rows, so a full card never leaves one stamp on its own.
  const columns = need <= 6 ? need : Math.ceil(need / 2);
  return (
    <span className={`guest-progress ${large ? "large" : ""}`}>
      {drawn
        ? <span aria-hidden="true" className="stamps" style={large ? { gridTemplateColumns: `repeat(${columns}, 34px)` } : undefined}>{Array.from({ length: need }, (_, index) => <i className={index < have ? "filled" : ""} key={index} />)}</span>
        : <span aria-hidden="true" className="bar"><i style={{ width: `${Math.min(100, (have / need) * 100)}%` }} /></span>}
      <span>{formatNumber(have)} of {formatNumber(need)}{large ? ` ${unit} toward ${large}` : !drawn ? ` ${unit}` : <span className="visually-hidden"> {unit}</span>}</span>
    </span>
  );
}
