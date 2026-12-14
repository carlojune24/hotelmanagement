<script lang="ts">
	import { adjective, finalRating, itemAverage, monthLabel } from '$lib/ipcr';

	type Item = {
		id: string;
		indicator: string;
		target: string;
		actual: string;
		quality: number | null;
		efficiency: number | null;
		timeliness: number | null;
		remarks: string;
	};
	type Sheet = {
		id: string;
		establishmentName: string;
		employeeName: string;
		position: string;
		month: string;
		ratedByName: string;
		decidedByName: string;
		items: Item[];
	};

	let { sheets }: { sheets: Sheet[] } = $props();

	const n = (v: number | null) => (v == null ? '' : String(v));
	const avg = (i: Item) => {
		const a = itemAverage(i);
		return a == null ? '' : a.toFixed(2);
	};
</script>

{#each sheets as s (s.id)}
	{@const rating = finalRating(s.items)}
	<section class="ip-page">
		<header>
			<div class="ip-est">{s.establishmentName}</div>
			<div class="ip-title">INDIVIDUAL PERFORMANCE COMMITMENT AND REVIEW (IPCR)</div>
			<div class="ip-period">Rating period: <strong>{monthLabel(s.month)}</strong></div>
		</header>

		<div class="ip-commit">
			<p>
				I, <u>&nbsp;{s.employeeName.toUpperCase()}&nbsp;</u>, <u>&nbsp;{s.position || '—'}&nbsp;</u> of
				{s.establishmentName}, commit to deliver and agree to be rated on the attainment of the following targets
				for the month of {monthLabel(s.month)}.
			</p>
			<div class="ip-sigs">
				<div class="ip-sig">
					<div class="ip-line"></div>
					<div>Ratee</div>
					<div class="ip-date">Date:</div>
				</div>
				<div class="ip-sig">
					<div class="ip-line">{s.decidedByName}</div>
					<div>Approved by (Main HR)</div>
					<div class="ip-date">Date:</div>
				</div>
			</div>
		</div>

		<table>
			<colgroup>
				<col style="width: 6mm" />
				<col style="width: 44mm" />
				<col style="width: 60mm" />
				<col style="width: 60mm" />
				<col style="width: 9mm" />
				<col style="width: 9mm" />
				<col style="width: 9mm" />
				<col style="width: 11mm" />
				<col />
			</colgroup>
			<thead>
				<tr>
					<th rowspan="2">#</th>
					<th rowspan="2">Output / duty</th>
					<th rowspan="2">Success indicator (target)</th>
					<th rowspan="2">Actual accomplishment</th>
					<th colspan="4">Rating</th>
					<th rowspan="2">Remarks</th>
				</tr>
				<tr>
					<th>Q</th>
					<th>E</th>
					<th>T</th>
					<th>A</th>
				</tr>
			</thead>
			<tbody>
				{#each s.items as item, i (item.id)}
					<tr>
						<td class="ip-num">{i + 1}</td>
						<td>{item.indicator}</td>
						<td>{item.target}</td>
						<td>{item.actual}</td>
						<td class="ip-num">{n(item.quality)}</td>
						<td class="ip-num">{n(item.efficiency)}</td>
						<td class="ip-num">{n(item.timeliness)}</td>
						<td class="ip-num"><strong>{avg(item)}</strong></td>
						<td>{item.remarks}</td>
					</tr>
				{/each}
			</tbody>
			<tfoot>
				<tr>
					<td colspan="7" class="ip-right">Final average rating</td>
					<td class="ip-num"><strong>{rating?.toFixed(2) ?? ''}</strong></td>
					<td></td>
				</tr>
				<tr>
					<td colspan="7" class="ip-right">Adjectival rating</td>
					<td colspan="2"><strong>{adjective(rating)}</strong></td>
				</tr>
			</tfoot>
		</table>

		<div class="ip-boxes">
			<div class="ip-box">
				<div class="ip-cap">Discussed with</div>
				<div class="ip-line">{s.employeeName}</div>
				<div>Ratee</div>
				<div class="ip-date">Date:</div>
			</div>
			<div class="ip-box">
				<div class="ip-cap">Assessed by</div>
				<div class="ip-line">{s.ratedByName}</div>
				<div>Immediate supervisor</div>
				<div class="ip-date">Date:</div>
			</div>
			<div class="ip-box">
				<div class="ip-cap">Final rating by</div>
				<div class="ip-line">{s.decidedByName}</div>
				<div>Main HR</div>
				<div class="ip-date">Date:</div>
			</div>
		</div>

		<p class="ip-legend">
			Legend: 5 – Outstanding · 4 – Very Satisfactory · 3 – Satisfactory · 2 – Unsatisfactory · 1 – Poor
			&nbsp;|&nbsp; Q – Quality · E – Efficiency · T – Timeliness · A – Average
		</p>
	</section>
{/each}

<style>
	.ip-page {
		width: 297mm;
		min-height: 210mm;
		margin: 0 auto 8mm;
		padding: 10mm;
		box-sizing: border-box;
		background: #fff;
		color: #111;
		font:
			400 8.5pt/1.35 'Inter Variable',
			system-ui,
			sans-serif;
		break-after: page;
		print-color-adjust: exact;
	}
	header {
		text-align: center;
		margin-bottom: 4mm;
	}
	.ip-est {
		font-weight: 700;
		font-size: 10pt;
	}
	.ip-title {
		font-weight: 700;
		font-size: 11pt;
		letter-spacing: 0.04em;
		margin-top: 1mm;
	}
	.ip-period {
		margin-top: 1mm;
	}
	.ip-commit {
		display: flex;
		gap: 8mm;
		align-items: flex-end;
		margin-bottom: 4mm;
	}
	.ip-commit p {
		flex: 1;
		margin: 0;
	}
	.ip-sigs {
		display: flex;
		gap: 6mm;
	}
	.ip-sig {
		width: 52mm;
		text-align: center;
		font-size: 7.5pt;
	}
	.ip-line {
		min-height: 5mm;
		border-bottom: 0.75px solid #111;
		font-weight: 700;
		font-size: 8.5pt;
		text-transform: uppercase;
		display: flex;
		align-items: flex-end;
		justify-content: center;
	}
	.ip-date {
		text-align: left;
		margin-top: 1.5mm;
	}
	table {
		width: 100%;
		border-collapse: collapse;
		table-layout: fixed;
	}
	th,
	td {
		border: 0.75px solid #111;
		padding: 1.2mm 1.5mm;
		vertical-align: top;
		overflow-wrap: anywhere;
	}
	th {
		font-weight: 700;
		font-size: 7.5pt;
		text-align: center;
		vertical-align: middle;
		background: #f0efec;
	}
	tbody tr {
		break-inside: avoid;
	}
	.ip-num {
		text-align: center;
		font-variant-numeric: tabular-nums;
	}
	.ip-right {
		text-align: right;
		font-weight: 700;
	}
	.ip-boxes {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 8mm;
		margin-top: 6mm;
		break-inside: avoid;
	}
	.ip-box {
		border: 0.75px solid #111;
		padding: 2mm 3mm 2.5mm;
		text-align: center;
		font-size: 7.5pt;
	}
	.ip-cap {
		text-align: left;
		font-weight: 700;
		margin-bottom: 6mm;
	}
	.ip-legend {
		margin-top: 4mm;
		font-size: 7pt;
		color: #444;
	}
</style>
