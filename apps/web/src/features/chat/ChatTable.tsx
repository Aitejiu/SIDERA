import {
  Children, isValidElement, useCallback, useEffect, useId, useRef, useState,
  type CSSProperties, type ReactNode,
} from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Maximize2, Search, X } from "lucide-react";
import type { ExtraProps } from "react-markdown";

import { ChatCopyButton } from "./ChatCopyButton";

type TableNode = NonNullable<ExtraProps["node"]>;
type HastNode = TableNode["children"][number];
type Cell = { content: ReactNode; text: string; align: CSSProperties["textAlign"] };
type Row = { index: number; cells: Cell[] };
type Model = { header: Cell[]; rows: Row[] };
type Sort = { column: number; direction: "ascending" | "descending" } | null;

const initialWidth = 192;
const minimumWidth = 80;
const maximumWidth = 800;
const rowNumberWidth = 56;

function elements(children: ReactNode) {
  return Children.toArray(children).filter(isValidElement<{ children?: ReactNode }>);
}

function hastElements(node: TableNode) {
  return node.children.filter((child): child is TableNode => child.type === "element");
}

function readableText(node: HastNode): string {
  if (node.type === "text") return node.value;
  if (node.type !== "element" || node.tagName === "img") return "";
  if (node.tagName === "br") return "\n";
  return node.children.map(readableText).join("");
}

function tableModel(node: TableNode, children: ReactNode): Model {
  const sourceRows = hastElements(node).flatMap((section) => hastElements(section));
  const renderedRows = elements(children).flatMap((section) => elements(section.props.children));
  const rows = sourceRows.map((row, index) => {
    const renderedCells = elements(renderedRows[index]?.props.children);
    return { index, cells: hastElements(row).map<Cell>((cell, column) => {
      const align = cell.properties.align;
      return {
        content: renderedCells[column]?.props.children,
        text: readableText(cell),
        align: align === "left" || align === "right" || align === "center" ? align : undefined,
      };
    }) };
  });
  return { header: rows[0]?.cells ?? [], rows: rows.slice(1) };
}

function tableCsv({ header, rows }: Model) {
  return [header, ...rows.map((row) => row.cells)].map((cells) => cells.map(({ text }) => {
    const value = /^\s*[=+\-@]/u.test(text) ? `'${text}` : text;
    return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
  }).join(",")).join("\r\n");
}

export function ChatTable({ node, children, source }: { node: TableNode; children: ReactNode; source: string }) {
  const [expanded, setExpanded] = useState(false);
  const close = useCallback(() => setExpanded(false), []);
  const model = tableModel(node, children);

  return (
    <div className="chat-table">
      <div className="chat-table__toolbar">
        <ChatCopyButton source={source} kind="table-markdown" />
        <button className="icon-button" type="button" aria-label="展开表格" title="展开表格"
          onClick={(event) => { if (!event.currentTarget.matches(":disabled")) setExpanded(true); }}>
          <Maximize2 size={16} aria-hidden="true" />
        </button>
      </div>
      <TableView model={model} rows={model.rows} expanded={false} />
      {expanded ? <TableDialog model={model} source={source} onClose={close} /> : null}
    </div>
  );
}

function TableDialog({ model, source, onClose }: { model: Model; source: string; onClose: () => void }) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const filterRef = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<Sort>(null);

  useEffect(() => {
    const previousActiveElement = document.activeElement;
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const handleClose = () => { if (!dialog.open) onClose(); };
    dialog.addEventListener("close", handleClose);
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
    filterRef.current?.focus();
    return () => {
      dialog.removeEventListener("close", handleClose);
      dialog.close?.();
      if (previousActiveElement instanceof HTMLElement && previousActiveElement.isConnected) previousActiveElement.focus();
    };
  }, [onClose]);

  const query = filter.toLocaleLowerCase();
  const rows = model.rows.filter((row) => row.cells.some((cell) => cell.text.toLocaleLowerCase().includes(query)));
  if (sort) {
    rows.sort((a, b) => {
      const comparison = (a.cells[sort.column]?.text ?? "").localeCompare(b.cells[sort.column]?.text ?? "", undefined,
        { numeric: true, sensitivity: "base" });
      return comparison * (sort.direction === "ascending" ? 1 : -1) || a.index - b.index;
    });
  }

  function changeSort(column: number) {
    setSort((current) => current?.column !== column ? { column, direction: "ascending" }
      : current.direction === "ascending" ? { column, direction: "descending" } : null);
  }

  return (
    <dialog ref={dialogRef} className="chat-table-dialog" aria-modal="true" aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <div className="chat-table-dialog__heading">
        <h2 id={titleId}>表格</h2>
        <span className="chat-table-dialog__count" aria-live="polite">{rows.length} / {model.rows.length} 行 · {model.header.length} 列</span>
        <button className="icon-button" type="button" aria-label="关闭表格" title="关闭表格" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="chat-table-dialog__toolbar">
        <div className="chat-table-dialog__filter">
          <Search size={16} aria-hidden="true" />
          <input ref={filterRef} type="search" aria-label="筛选表格" placeholder="筛选表格" value={filter}
            onChange={(event) => setFilter(event.target.value)} />
          {filter ? <button className="icon-button" type="button" aria-label="清除筛选" title="清除筛选"
            onClick={() => { setFilter(""); filterRef.current?.focus(); }}><X size={14} aria-hidden="true" /></button> : null}
        </div>
        <ChatCopyButton source={source} kind="table-markdown" label="Markdown" />
        <ChatCopyButton source={tableCsv(model)} kind="table-csv" label="CSV" />
      </div>
      <TableView model={model} rows={rows} expanded sort={sort} onSort={changeSort} />
    </dialog>
  );
}

function TableView({ model, rows, expanded, sort, onSort }: {
  model: Model;
  rows: Row[];
  expanded: boolean;
  sort?: Sort;
  onSort?: (column: number) => void;
}) {
  const [widths, setWidths] = useState<number[]>([]);
  const columnWidths = model.header.map((_, index) => widths[index] ?? initialWidth);
  const width = columnWidths.reduce((sum, current) => sum + current, expanded ? rowNumberWidth : 0);
  function resize(column: number, nextWidth: number) {
    if (!Number.isFinite(nextWidth)) return;
    setWidths((current) => {
      const next = [...current];
      next[column] = Math.max(minimumWidth, Math.min(maximumWidth, nextWidth));
      return next;
    });
  }

  return (
    <div className="chat-markdown__table" role="region" aria-label="表格" tabIndex={0}>
      <table className="chat-table__data" style={{ width }}>
        <colgroup>
          {expanded ? <col style={{ width: rowNumberWidth }} /> : null}
          {columnWidths.map((columnWidth, index) => <col key={index} style={{ width: columnWidth }} />)}
        </colgroup>
        <thead>
          <tr>
            {expanded ? <th scope="col" className="chat-table__number">序号</th> : null}
            {model.header.map((cell, column) => (
              <th key={column} scope="col" aria-label={cell.text || `第 ${column + 1} 列`} style={{ textAlign: cell.align }}
                aria-sort={expanded ? sort?.column === column ? sort.direction : "none" : undefined}
                onClick={expanded ? (event) => {
                  if (!(event.target as HTMLElement).closest("button, a") && !event.currentTarget.closest("fieldset[disabled]")) onSort?.(column);
                } : undefined}>
                <div className="chat-table__heading">
                  <span>{cell.content}</span>
                  {expanded ? <button className="chat-table__sort" type="button" aria-label={`按 ${cell.text || `第 ${column + 1} 列`} 排序`}
                    title={`按 ${cell.text || `第 ${column + 1} 列`} 排序`} onClick={() => onSort?.(column)}>
                    {sort?.column === column ? sort.direction === "ascending" ? <ArrowUp size={14} aria-hidden="true" />
                      : <ArrowDown size={14} aria-hidden="true" /> : <ArrowUpDown size={14} aria-hidden="true" />}
                  </button> : null}
                </div>
                <ColumnResize column={column} width={columnWidths[column]!} onResize={(next) => resize(column, next)} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={row.index}>
              {expanded ? <td className="chat-table__number">{index + 1}</td> : null}
              {row.cells.map((cell, column) => <td key={column} style={{ textAlign: cell.align }}>{cell.content}</td>)}
            </tr>
          ))}
          {expanded && rows.length === 0 ? <tr><td className="chat-table__empty" colSpan={model.header.length + 1}>无匹配行</td></tr> : null}
        </tbody>
      </table>
    </div>
  );
}

function ColumnResize({ column, width, onResize }: { column: number; width: number; onResize: (width: number) => void }) {
  const stopDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => stopDrag.current?.(), []);

  return <button className="chat-table__resize" type="button" role="separator" aria-orientation="vertical"
    aria-label={`调整第 ${column + 1} 列宽度`} title={`调整第 ${column + 1} 列宽度`}
    aria-valuemin={minimumWidth} aria-valuemax={maximumWidth} aria-valuenow={width} aria-valuetext={`${width} px`}
    onKeyDown={(event) => {
      if (event.currentTarget.matches(":disabled")) return;
      const keys: Record<string, number> = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: minimumWidth, End: maximumWidth };
      const next = keys[event.key];
      if (next === undefined) return;
      event.preventDefault();
      onResize(next);
    }}
    onPointerDown={(event) => {
      const target = event.currentTarget;
      if (target.matches(":disabled") || event.button !== 0 || !Number.isFinite(event.clientX)) return;
      event.preventDefault();
      target.focus();
      stopDrag.current?.();
      const startX = event.clientX;
      const pointerId = event.pointerId;
      const move = (next: PointerEvent) => {
        if (target.matches(":disabled")) { stopDrag.current?.(); return; }
        if (next.pointerId === pointerId) onResize(width + next.clientX - startX);
      };
      const finish = (next: PointerEvent) => { if (next.pointerId === pointerId) stopDrag.current?.(); };
      stopDrag.current = () => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        stopDrag.current = null;
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    }} />;
}
