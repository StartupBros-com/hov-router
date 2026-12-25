import { Button } from "../ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "../ui/dialog";

interface DeleteComboDialogProps {
	comboName: string;
	onConfirm: () => void;
	onCancel: () => void;
}

export function DeleteComboDialog({
	comboName,
	onConfirm,
	onCancel,
}: DeleteComboDialogProps) {
	return (
		<Dialog open onOpenChange={(open) => !open && onCancel()}>
			<DialogContent role="alertdialog" className="max-w-md">
				<DialogHeader>
					<DialogTitle>Delete combo?</DialogTitle>
					<DialogDescription>
						'{comboName}' and its slots will be removed. This cannot be undone.
					</DialogDescription>
				</DialogHeader>
				<DialogFooter>
					<Button size="touch" variant="outline" onClick={onCancel}>
						Cancel
					</Button>
					<Button size="touch" variant="destructive" onClick={onConfirm}>
						Delete combo
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
