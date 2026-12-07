// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Locked supply: what the epoch lockup rule makes unspendable, plus the
// treasury amount Bloch Inc. restricted by a signed undertaking. Figures are
// fixed readings, not live ones, so each row says where it can be checked.
import { Link } from "../lib/router";

const UNDERTAKING_PDF = "/lockup/Bloch-Inc-Lock-Up-Undertaking-2026-12-05.pdf";
const SIGNED_SHA256 = "0cadb33710256d05a7b78161b493a2ea018899ce1dd219ef07675c2e6cb4a8b0";
const TEXT_SHA256 = "f3aaf314034c356fb2f31628c28cf3630d2eab48111608c67ce612bfc1866da1";

interface Row {
  what: string;
  address?: string;
  outputs: string;
  bloch: string;
  by: string;
  until: string;
}

const ROWS: Row[] = [
  {
    what: "Founder address",
    address: "bloch1q21431f0b5eaa0a0ac7ed19ffcbaccdac15796072299aece0",
    outputs: "40",
    bloch: "8,219,999,998.99997833",
    by: "Protocol",
    until: "13 Aug 2027 (epoch 32,850)",
  },
  {
    what: "Genesis-3 outputs still unspent at activation (13 holders)",
    outputs: "34,394",
    bloch: "1,413,270,047.35152951",
    by: "Protocol",
    until: "13 Aug 2027 (epoch 32,850)",
  },
  {
    what: "Team address",
    address: "bloch1qdedb18711a1383fa11cd43624c4ee5653ef688b132218c79",
    outputs: "8",
    bloch: "500,000,000.00000000",
    by: "Protocol",
    until: "13 Aug 2028 (epoch 65,790)",
  },
  {
    what: "Bloch Inc. treasury",
    address: "bloch1qe986db5149cff7499b282a048272a09aff0af4ff84242073",
    outputs: "",
    bloch: "8,030,000,000.00000000",
    by: "Signed undertaking",
    until: "13 Aug 2027 (epoch 32,850)",
  },
];

export function LockupPage() {
  return (
    <div className="container">
      <h1 className="page-title">Locked supply</h1>
      <p className="page-lede">
        18,163,270,046.35 BLCH cannot be moved before 13 August 2027. 500,000,000 of them stay
        locked until 13 August 2028.
      </p>

      <section className="card">
        <div className="table-wrap">
          <table className="tbl">
            <thead>
              <tr>
                <th>Locked</th>
                <th className="num">Outputs</th>
                <th className="num">BLCH</th>
                <th>By</th>
                <th>Until</th>
              </tr>
            </thead>
            <tbody>
              {ROWS.map((r) => (
                <tr key={r.what}>
                  <td>
                    {r.what}
                    {r.address && (
                      <>
                        <br />
                        <Link className="mono-link" to={`/hash/${r.address}`}>
                          <code>{r.address}</code>
                        </Link>
                      </>
                    )}
                  </td>
                  <td className="num">{r.outputs}</td>
                  <td className="num">{r.bloch}</td>
                  <td>{r.by}</td>
                  <td>{r.until}</td>
                </tr>
              ))}
              <tr>
                <td>
                  <b>Total</b>
                </td>
                <td className="num" />
                <td className="num">
                  <b>18,163,270,046.35150784</b>
                </td>
                <td />
                <td />
              </tr>
            </tbody>
          </table>
        </div>
        <p className="lookup-hint">
          The protocol lock is a consensus rule active since epoch 10,440 (7 December 2026, 21:31:19
          UTC). Protocol figures measured on mainnet at epoch 10,444. For every unspent output a
          node's <code>getutxos</code> answer carries <code>lockup.locked</code> and the unlock epoch.
        </p>
      </section>

      <section className="card">
        <h2 className="snap-h2">Bloch Inc. lock-up undertaking</h2>
        <p className="snap-body">
          Bloch Inc. and its founder undertook not to sell or otherwise dispose of 8,030,000,000 BLCH
          of the treasury until 13 August 2027. The treasury balance must stay at or above
          8,429,257,047.35629101 BLCH: the committed amount plus the 399,257,047.35629101 BLCH of the
          treasury held by the protocol lock.
        </p>
        <p className="snap-body">
          <a href={UNDERTAKING_PDF}>Read the undertaking (PDF)</a>
        </p>
        <p className="lookup-hint">
          Signed on 5 December 2026 with an ICP-Brasil (gov.br) digital certificate, in the
          founder's own name and on behalf of Bloch Inc. The PDF above is the signed text without the
          digital signature, whose certificate carries the signer's personal data. The signed file
          is this PDF with the signature appended.
          <br />
          SHA-256 of this PDF: <code>{TEXT_SHA256}</code>
          <br />
          SHA-256 of the signed file: <code>{SIGNED_SHA256}</code>
        </p>
      </section>
    </div>
  );
}
