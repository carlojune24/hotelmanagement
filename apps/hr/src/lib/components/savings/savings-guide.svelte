<script lang="ts">
	import HelpIcon from '@lucide/svelte/icons/circle-help';
	import { money } from '$lib/components/payroll/money';
	import { Button } from '$lib/components/ui/button/index.js';
	import * as Popover from '$lib/components/ui/popover/index.js';

	let { target }: { target: number } = $props();
</script>

<Popover.Root>
	<Popover.Trigger>
		{#snippet child({ props })}
			<Button {...props} variant="outline" size="sm" class="gap-1.5">
				<HelpIcon class="size-4" /> How it works
			</Button>
		{/snippet}
	</Popover.Trigger>
	<Popover.Content align="end" class="w-96 max-w-[calc(100vw-2rem)] space-y-3 text-sm text-ink">
		<p class="font-medium">How savings work</p>
		<dl class="space-y-2">
			<div>
				<dt class="font-medium">Deduction</dt>
				<dd class="text-ink-muted">
					Taken last, after tax, contributions and loans. If pay runs short, less is saved. The missing part is not added to
					the next payslip.
				</dd>
			</div>
			<div>
				<dt class="font-medium">Target</dt>
				<dd class="text-ink-muted">
					Payroll stops by itself at exactly {money(target)}. Change it under
					<a href="/settings?tab=savings" class="underline underline-offset-4">Settings</a>.
				</dd>
			</div>
			<div>
				<dt class="font-medium">What counts</dt>
				<dd class="text-ink-muted">Locked and released payslips, plus what was saved before this system. A draft does not count.</dd>
			</div>
			<div>
				<dt class="font-medium">Est. earnings</dt>
				<dd class="text-ink-muted">
					Each member's part of the interest borrowers have paid, less expenses. Saving more, or for longer, earns more. It can
					still change until you share the year under Yearly sharing.
				</dd>
			</div>
			<div>
				<dt class="font-medium">Owes</dt>
				<dd class="text-ink-muted">What pays off the loan today. Interest for the months still ahead is not included.</dd>
			</div>
			<div>
				<dt class="font-medium">Stopping</dt>
				<dd class="text-ink-muted">Stop a member to pause their deductions. Their money stays in the fund until you resume.</dd>
			</div>
		</dl>
	</Popover.Content>
</Popover.Root>
