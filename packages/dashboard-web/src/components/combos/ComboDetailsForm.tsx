import type { Combo } from "@hov-router/types";
import { useState } from "react";
import { useUpdateCombo } from "../../hooks/queries";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";

/** Name and description of a saved combo. Mount it keyed by the combo id. */
export function ComboDetailsForm({ combo }: { combo: Combo }) {
	const [name, setName] = useState(combo.name);
	const [description, setDescription] = useState(combo.description ?? "");
	const updateCombo = useUpdateCombo();

	const unchanged =
		name.trim() === combo.name && description === (combo.description ?? "");

	return (
		<form
			className="space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				updateCombo.mutate({
					id: combo.id,
					name: name.trim(),
					description: description.trim(),
				});
			}}
		>
			<div className="space-y-2">
				<Label htmlFor="combo-edit-name">Name</Label>
				<Input
					id="combo-edit-name"
					value={name}
					onChange={(e) => setName(e.target.value)}
					maxLength={100}
					className="h-11"
				/>
			</div>
			<div className="space-y-2">
				<Label htmlFor="combo-edit-description">Description</Label>
				<Input
					id="combo-edit-description"
					value={description}
					onChange={(e) => setDescription(e.target.value)}
					placeholder="Optional description"
					className="h-11"
				/>
			</div>
			{updateCombo.isError && (
				<p className="text-sm text-destructive" role="alert">
					Failed to save. Please try again.
				</p>
			)}
			<Button
				type="submit"
				size="touch"
				variant="outline"
				disabled={!name.trim() || unchanged || updateCombo.isPending}
			>
				{updateCombo.isPending ? "Saving…" : "Save details"}
			</Button>
		</form>
	);
}
